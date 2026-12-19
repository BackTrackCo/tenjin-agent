import { existsSync } from 'node:fs';
import { lstat, opendir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../../package.json';
import { persistRouterProject } from '../commands/config';
import type { CommandContext, CommandResult } from '../context';
import { writeFileAtomic } from '../lib/atomic-json';
import { resolveCodex } from '../lib/codex-bin';
import { codexHome } from '../lib/codex-home';
import { loadRawConfig } from '../lib/config';
import { CliError } from '../lib/errors';
import { launcherDir } from '../lib/paths';
import type { RuntimeSetup, setupRuntime } from '../lib/runtime';
import { claudeConfigDir, findClaudeBinary, jsonResult, runClaude } from './claude-cli';
import type { ClaudeBinary } from './claude-cli';
import { accessOf, frontmatterKeys, frontmatterOf } from './agent-tools';
import type { CodexRun } from './codex-install';
import { recordInstalledHost } from './hosts';
import { runtimeLaunch } from './install';
import { PLUGIN_ID, TOOL_PREFIX, type Harness } from './names';
import { inspectPluginFolder, removePluginFolder, type FolderOwner } from './plugin-folder';
import { recordedInstalls, registerPlugin, type InstallRecord } from './plugin-registration';

/**
 * EVERVERB TAKES OVER FROM TENJIN. EverVerb shares Tenjin's data folder, wallet,
 * keychain entries and `TENJIN_*` variables, so nothing moves. `eververb install`
 * first checks what Tenjin set up ({@link checkTenjin}), before it writes
 * anything. Before its own install it adds EverVerb's tool name beside each of
 * Tenjin's in the settings files and agent definitions of the user and of every
 * project Claude Code knows ({@link coverBoth}), so each rule holds for both
 * routers whatever stops the run. After its own install ({@link replaceTenjin})
 * it:
 *
 *   1. sets EverVerb up for the same agents, scopes and projects, checks each,
 *      and turns EverVerb off in each settings file that turned Tenjin off
 *      ({@link offWhereTenjinOff});
 *   2. removes Tenjin's plugins, then its marketplace entry, launcher and runtime,
 *      and never the shared data.
 *
 * Then, whatever failed, EverVerb goes off there again ({@link installThenReplace}).
 *
 * No `claude` or `codex` to remove Tenjin's plugin with, or agent frontmatter
 * this cannot add EverVerb's tool to, refuses before anything is written. A
 * file that cannot take EverVerb's name stops the run before EverVerb is set
 * up. A later failure leaves Tenjin's plugins in place. Tenjin's names stay
 * in the files. Nothing asks: a run with no terminal (Tenjin's own move runs
 * `eververb install` that way) does the same.
 *
 * Everything that knows Tenjin's names lives here, so this file goes when Tenjin
 * retires.
 */

const TENJIN_PLUGIN = 'tenjin@tenjin';
const TENJIN_MARKETPLACE = 'tenjin';
/** Tenjin's plugin folder (`skills/tenjin-router`): its manifest name, its marker and the files it ships. */
const TENJIN_FOLDER_OWNER: FolderOwner = {
  name: 'tenjin',
  marker: 'tenjin-cli',
  files: [
    '.mcp.json',
    'types/index.d.ts',
    'hooks/hook-data.ts',
    'hooks/model-viewer.tsx',
    'hooks/register.tsx',
    'hooks/hooks.json',
    'skills/tenjin-pay/SKILL.md',
    '.claude-plugin/plugin.json',
  ],
};
const TENJIN_FOLDER = 'tenjin-router';
const TENJIN_TOOLS = 'mcp__plugin_tenjin_router';
const TENJIN_LAUNCHER_MARKER = 'tenjin-runtime-launcher';
const TENJIN_HOSTS_FILE = 'installed-hosts.json';
const TENJIN_RUNTIME = 'runtime';

export const REPLACED_LINE =
  'Replaced Tenjin with EverVerb. Your wallet, balance and settings stay the same.';

export interface TenjinDeps {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  findClaude?: (env: NodeJS.ProcessEnv) => ClaudeBinary | null;
}

export interface TenjinSwapDeps extends TenjinDeps {
  /** The install run's runtime setup, which the hosts already ran. */
  runtime: (o: Parameters<typeof setupRuntime>[0]) => Promise<RuntimeSetup>;
  /** The marketplace folder and CLI entry with no runtime (a source checkout). */
  hostsDir?: string | null;
  cliEntry?: string;
  /** Sets EverVerb up for Codex; production runs the Codex install. */
  codexInstall?: () => Promise<unknown>;
  /** One `codex` command. */
  runCodex?: (args: string[]) => Promise<CodexRun>;
}

/** A settings file or agent definition by its real path, its kind from where it was found: a link's target may have any name. */
interface CoveredFile {
  path: string;
  agent: boolean;
}

/** What Tenjin set up here, as {@link checkTenjin} found it. */
export interface TenjinSetup {
  binary: ClaudeBinary | null;
  /** Claude Code's records of Tenjin's plugin, in folders that still exist. */
  records: InstallRecord[];
  /** Tenjin's plugin folders, written where no `claude` ran. */
  folders: { target: InstallRecord; path: string }[];
  /** Every Claude Code scope and project Tenjin is set up for. */
  targets: InstallRecord[];
  codex: boolean;
  launchers: string[];
  runtime: string | null;
  /** The settings files and agent definitions that need EverVerb's name beside Tenjin's, links resolved. */
  files: CoveredFile[];
  /** The settings files that turn Tenjin's plugin off (`enabledPlugins`), links resolved. */
  off: string[];
}

class SwapRefused extends Error {
  constructor(
    why: string,
    readonly fix: string,
  ) {
    super(why.replace(/\.$/, ''));
  }
}

const AGAIN = 'Run `eververb install` again.';
const keyOf = (r: InstallRecord): string => r.projectPath ?? 'user';
const labelOf = (r: InstallRecord): string =>
  r.projectPath === null ? 'Claude Code (user scope)' : `Claude Code (project ${r.projectPath})`;

async function isDir(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() === true;
}

/** Whether Codex's config lists the plugin `id`, as `codex plugin add` writes it there. */
async function codexLists(home: string, env: NodeJS.ProcessEnv, id: string): Promise<boolean> {
  return (
    await readFile(join(codexHome(home, env), 'config.toml'), 'utf8').catch(() => '')
  ).includes(`"${id}"`);
}

/** The hosts Tenjin's install recorded in the shared data dir. */
async function tenjinHosts(dataDir: string): Promise<string[]> {
  try {
    const hosts = (
      JSON.parse(await readFile(join(dataDir, TENJIN_HOSTS_FILE), 'utf8')) as { hosts?: unknown }
    ).hosts;
    return Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === 'string') : [];
  } catch {
    return [];
  }
}

/** Every project Claude Code has opened, from its global config (`projects` in `.claude.json`). */
async function claudeProjects(env: NodeJS.ProcessEnv, home: string): Promise<string[]> {
  const dir = env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR.length > 0;
  const file = join(dir ? env.CLAUDE_CONFIG_DIR! : home, '.claude.json');
  try {
    const projects = (JSON.parse(await readFile(file, 'utf8')) as { projects?: unknown }).projects;
    return typeof projects === 'object' && projects !== null && !Array.isArray(projects)
      ? Object.keys(projects).filter((p) => isAbsolute(p))
      : [];
  } catch {
    return [];
  }
}

/** Every `.md` under an agents folder, `.git` skipped and no nested folder link followed. */
async function agentFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const opened = await opendir(current).catch(() => null);
    if (opened === null) return;
    for await (const entry of opened) {
      if (entry.name === '.git') continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.md')) {
        files.push(path);
      }
    }
  };
  await walk(dir);
  return files;
}

/** The settings files of the user and of each project. */
const settingsFiles = (config: string, projects: readonly string[]): string[] => [
  join(config, 'settings.json'),
  ...projects.flatMap((p) => [
    join(p, '.claude', 'settings.json'),
    join(p, '.claude', 'settings.local.json'),
  ]),
];

/** The files that need EverVerb's name beside Tenjin's, each once by its real path; refuses an agent this cannot edit. */
async function filesToCover(
  env: NodeJS.ProcessEnv,
  home: string,
  projects: readonly string[],
): Promise<CoveredFile[]> {
  const config = claudeConfigDir(env, home);
  const candidates = settingsFiles(config, projects).map((path) => ({ path, agent: false }));
  for (const dir of [
    join(config, 'agents'),
    ...projects.map((p) => join(p, '.claude', 'agents')),
  ]) {
    for (const path of await agentFiles(dir)) candidates.push({ path, agent: true });
  }
  const files = new Map<string, CoveredFile>();
  for (const { path: candidate, agent } of candidates) {
    const path = await realpath(candidate).catch(() => null);
    if (path === null || files.has(path)) continue;
    if ((await stat(path).catch(() => null))?.isFile() !== true) continue;
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null || !text.includes(TENJIN_TOOLS)) continue;
    // A file with no frontmatter (a README, notes) is no agent to Claude Code.
    if (agent && frontmatterOf(text) === null) continue;
    const next = bothNames(agent, text);
    // An agent must give EverVerb's tool what it gives Tenjin's, as Claude Code reads it.
    if (
      next === null ||
      (agent &&
        accessOf(next, `${TOOL_PREFIX}__request`) !== accessOf(text, `${TENJIN_TOOLS}__request`))
    ) {
      throw new SwapRefused(
        `${path} names Tenjin's tools in agent frontmatter that this cannot add EverVerb's tool to`,
        `Write its \`tools\` and \`disallowedTools\` lists on one line or as \`- item\` lines, name EverVerb's tool in place of Tenjin's anywhere else in its frontmatter, then run \`eververb install\` again.`,
      );
    }
    if (next !== text) files.set(path, { path, agent });
  }
  return [...files.values()];
}

/** The settings files that turn Tenjin's plugin off, each once by its real path. */
async function tenjinOff(paths: readonly string[]): Promise<string[]> {
  const off = new Set<string>();
  for (const candidate of paths) {
    const path = await realpath(candidate).catch(() => null);
    if (path === null) continue;
    const plugins = settingsJson(await readFile(path, 'utf8').catch(() => ''))?.enabledPlugins;
    if (isRecord(plugins) && plugins[TENJIN_PLUGIN] === false) off.add(path);
  }
  return [...off];
}

const refusedBefore = (err: SwapRefused): CliError =>
  new CliError('REFUSED', `Tenjin was not replaced: ${err.message}. Nothing was changed.`, {
    fix: err.fix,
  });

/**
 * What Tenjin set up here, or null where it set up nothing. Writes nothing.
 * Refuses, before `eververb install` writes anything, what would fail the
 * replacement every time.
 */
export async function checkTenjin(
  ctx: CommandContext,
  deps: TenjinDeps = {},
): Promise<TenjinSetup | null> {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const platform = deps.platform ?? process.platform;
  const recorded = await recordedInstalls(env, home, TENJIN_PLUGIN);
  const records: InstallRecord[] = [];
  for (const r of recorded ?? []) {
    if (r.projectPath === null || (await isDir(r.projectPath))) records.push(r);
  }
  const known: string[] = [];
  for (const p of new Set([
    ...((await loadRawConfig(ctx.dataDir)).install?.routerProjects ?? []),
    ...(await claudeProjects(env, home)),
  ])) {
    if (await isDir(p)) known.push(p);
  }
  const folders: TenjinSetup['folders'] = [];
  for (const [target, path] of [
    [
      { scope: 'user', projectPath: null },
      join(claudeConfigDir(env, home), 'skills', TENJIN_FOLDER),
    ] as const,
    ...known.map(
      (p) =>
        [{ scope: 'local', projectPath: p }, join(p, '.claude', 'skills', TENJIN_FOLDER)] as const,
    ),
  ]) {
    if ((await inspectPluginFolder(path, TENJIN_FOLDER_OWNER)) === 'ours')
      folders.push({ target, path });
  }
  const targets = new Map<string, InstallRecord>();
  for (const r of [...records, ...folders.map((f) => f.target)]) targets.set(keyOf(r), r);
  const launchers: string[] = [];
  for (const name of ['tenjin', 'tenjin.cmd']) {
    const path = join(launcherDir(home), name);
    if ((await lstat(path).catch(() => null))?.isFile() !== true) continue;
    if ((await readFile(path, 'utf8').catch(() => '')).includes(TENJIN_LAUNCHER_MARKER)) {
      launchers.push(path);
    }
  }
  // Codex as Tenjin's record names it. Without a `codex` to run, its plugin is
  // gone only when Codex's config no longer lists it.
  const codexNamed = (await tenjinHosts(ctx.dataDir)).includes('codex');
  const codexRuns = resolveCodex(env, platform) !== null;
  const codexListed = codexNamed && !codexRuns && (await codexLists(home, env, TENJIN_PLUGIN));
  const runtime = join(ctx.dataDir, TENJIN_RUNTIME);
  const found = targets.size > 0 || codexNamed || launchers.length > 0 || existsSync(runtime);
  if (!found) return null;

  const binary = (deps.findClaude ?? findClaudeBinary)(env);
  try {
    if (recorded === null) {
      throw new SwapRefused(
        "Claude Code's plugin record (plugins/installed_plugins.json) could not be read, so Tenjin's plugin could not be found",
        'Check that Claude Code starts, then run `eververb install` again.',
      );
    }
    if (records.length > 0 && binary === null) {
      throw new SwapRefused(
        "Claude Code lists Tenjin's plugin, and no `claude` command was found to remove it",
        'Run `eververb install` where the `claude` command works.',
      );
    }
    if (codexListed) {
      throw new SwapRefused(
        "Codex lists Tenjin's plugin, and no `codex` command was found to replace it",
        'Run `eververb install` where the `codex` command works.',
      );
    }
    const projects = [
      ...new Set([
        ...[...targets.values()].flatMap((t) => (t.projectPath === null ? [] : [t.projectPath])),
        ...known,
        deps.cwd ?? process.cwd(),
      ]),
    ];
    return {
      binary,
      records,
      folders,
      targets: [...targets.values()],
      codex: codexNamed && codexRuns,
      launchers,
      runtime: existsSync(runtime) ? runtime : null,
      files: await filesToCover(env, home, projects),
      off: await tenjinOff(settingsFiles(claudeConfigDir(env, home), projects)),
    };
  } catch (err) {
    if (err instanceof SwapRefused) throw refusedBefore(err);
    throw err;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function settingsJson(text: string): Record<string, unknown> | null {
  try {
    const json = JSON.parse(text) as unknown;
    return isRecord(json) ? json : null;
  } catch {
    return null;
  }
}

const asEverVerb = (entry: string): string => TOOL_PREFIX + entry.slice(TENJIN_TOOLS.length);
const isItem = (line: string): boolean => /^\s*-\s/.test(line);
/** One of Tenjin's tool names in agent frontmatter, with the quote around it. */
const TENJIN_TOKEN = /(['"]?)mcp__plugin_tenjin_router([\w*]*)\1/g;

/**
 * An agent file with EverVerb's tool beside each of Tenjin's in its `tools`
 * and `disallowedTools` lists: a `- item` naming Tenjin's tool is copied below
 * it, and on a one-line list each of Tenjin's names gets EverVerb's after it,
 * in the same quotes. What already names EverVerb's tool is left as it is.
 * Null where another frontmatter key (a hook's `matcher`, `description`) names
 * Tenjin's tool, or the frontmatter cannot be read.
 */
function withEverVerbTokens(text: string): string | null {
  const lines = text.split('\n');
  const keys = frontmatterKeys(text);
  if (keys === null || lines[0]?.trim() !== '---') return null;
  const out: string[] = [];
  for (const [i, line] of lines.entries()) {
    // The frontmatter starts on the line after the opening `---`.
    const key = keys[i - 1];
    if (key === undefined || !line.includes(TENJIN_TOOLS)) {
      out.push(line);
      continue;
    }
    if (key !== 'tools' && key !== 'disallowedTools') return null;
    if (!isItem(line)) {
      out.push(
        line.replace(TENJIN_TOKEN, (token, quote: string, rest: string) => {
          const eververb = `${quote}${TOOL_PREFIX}${rest}${quote}`;
          return line.includes(eververb) ? token : `${token}, ${eververb}`;
        }),
      );
      continue;
    }
    const copy = line.replaceAll(TENJIN_TOOLS, TOOL_PREFIX);
    // Only this list counts: the same entry under another key is another list.
    const listed = lines.some((other, j) => other === copy && keys[j - 1] === key);
    out.push(...(listed ? [line] : [line, copy]));
  }
  return out.join('\n');
}

/** A settings file with EverVerb's name added beside each of Tenjin's in its permission rules, or null when it needs none. */
function withBoth(text: string): string | null {
  const json = settingsJson(text);
  const permissions = json?.permissions;
  if (!isRecord(permissions)) return null;
  let changed = false;
  for (const key of ['allow', 'deny', 'ask']) {
    const list = permissions[key];
    if (!Array.isArray(list)) continue;
    const out = list.flatMap((rule: unknown) =>
      typeof rule === 'string' && rule.startsWith(TENJIN_TOOLS) && !list.includes(asEverVerb(rule))
        ? [rule, asEverVerb(rule)]
        : [rule],
    );
    if (out.length === list.length) continue;
    permissions[key] = out;
    changed = true;
  }
  return changed ? `${JSON.stringify(json, null, 2)}\n` : null;
}

/** A settings file's rules, or an agent's tool lists, naming EverVerb's tool beside each of Tenjin's; null for an agent this cannot edit. */
function bothNames(agent: boolean, text: string): string | null {
  return agent ? withEverVerbTokens(text) : (withBoth(text) ?? text);
}

/** Writes `text` over `path` in one step, keeping its mode. */
async function rewrite(path: string, text: string): Promise<void> {
  const mode = ((await stat(path).catch(() => null))?.mode ?? 0o644) & 0o777 || 0o644;
  await writeFileAtomic(path, text, { mode });
}

/**
 * Claude Code's install turns EverVerb on in its scope's settings file. In each
 * settings file that turned Tenjin off ({@link TenjinSetup.off}), EverVerb goes
 * off too. {@link replaceTenjin} runs this before it removes anything of
 * Tenjin's, and {@link installThenReplace} again, whatever failed.
 */
async function offWhereTenjinOff(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const json = settingsJson(await readFile(path, 'utf8'));
    const plugins = json?.enabledPlugins;
    if (!isRecord(plugins) || plugins[PLUGIN_ID] === false) continue;
    plugins[PLUGIN_ID] = false;
    await rewrite(path, `${JSON.stringify(json, null, 2)}\n`);
  }
}

/**
 * Adds EverVerb's tool name beside each of Tenjin's in every file
 * {@link checkTenjin} found, before anything sets EverVerb up. From then on each
 * rule and agent tool list holds for both routers, whatever stops the run.
 * Tenjin's names stay. A file that cannot be written stops the run.
 */
export async function coverBoth(setup: TenjinSetup): Promise<void> {
  for (const { path, agent } of setup.files) {
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) continue;
    const next = bothNames(agent, text);
    if (next === null || next === text) continue;
    try {
      await rewrite(path, next);
    } catch (err) {
      throw new CliError(
        'REFUSED',
        `Tenjin was not replaced: EverVerb's tool name could not be added to ${path} (${err instanceof Error ? err.message : String(err)}). EverVerb was not set up.`,
        { fix: `Make ${path} writable, then run \`eververb install\` again.` },
      );
    }
  }
}

async function defaultRunCodex(args: string[]): Promise<CodexRun> {
  const { runCodex } = await import('./codex-install');
  return runCodex(args);
}

/**
 * After a non-refresh install, where {@link checkTenjin} found Tenjin: EverVerb
 * takes over. Returns `installed` with the replacement's line and
 * `replacedTenjin` added. `done` names the hosts the install itself just set up.
 */
export async function replaceTenjin(
  installed: CommandResult,
  ctx: CommandContext,
  setup: TenjinSetup,
  done: readonly Harness[],
  deps: TenjinSwapDeps,
): Promise<CommandResult> {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const { binary } = setup;
  const runCodex = deps.runCodex ?? defaultRunCodex;
  try {
    // 1. EverVerb for every agent, scope and project Tenjin has, each checked.
    const rt = await deps.runtime({
      dataDir: ctx.dataDir,
      home,
      env,
      version: pkg.version,
      moduleDir: dirname(fileURLToPath(import.meta.url)),
      refresh: false,
    });
    const launch = runtimeLaunch(rt);
    for (const target of setup.targets) {
      const plugin = await registerPlugin({
        binary,
        scope: target.scope,
        version: launch?.version ?? pkg.version,
        env,
        home,
        cwd: target.projectPath ?? home,
        ...(launch !== null
          ? { hostsDir: launch.hostsDir, cliEntry: launch.cliEntry, node: launch.node }
          : {
              ...(deps.hostsDir !== undefined ? { hostsDir: deps.hostsDir } : {}),
              ...(deps.cliEntry !== undefined ? { cliEntry: deps.cliEntry } : {}),
            }),
      });
      if (plugin.state === 'failed') {
        throw new Error(
          `EverVerb could not be set up for ${labelOf(target)}: ${plugin.reason ?? 'unknown reason'}`,
        );
      }
      if (target.projectPath !== null) {
        await persistRouterProject(ctx.dataDir, target.projectPath).catch(() => undefined);
      }
    }
    // Before anything of Tenjin's goes: a run killed after that point is never retried as a swap.
    await offWhereTenjinOff(setup.off);
    if (setup.targets.length > 0) await recordInstalledHost(ctx.dataDir, 'claude');
    if (setup.codex) {
      if (!done.includes('codex')) {
        await (
          deps.codexInstall ??
          (async () =>
            (await import('./codex-install')).runCodexInstall({ noWallet: true }, ctx, {
              runtime: deps.runtime,
              funding: async () => undefined,
              isInteractive: false,
              homeDir: home,
              env,
            }))
        )();
      }
      if (!(await codexLists(home, env, PLUGIN_ID))) {
        throw new Error("Codex does not list EverVerb's plugin after its install");
      }
      await recordInstalledHost(ctx.dataDir, 'codex', async () => false);
    }

    // 2. Tenjin's plugins go.
    if (setup.codex) {
      const out = await runCodex(['plugin', 'remove', TENJIN_PLUGIN, '--json']);
      if (out.code !== 0 && !/not (installed|found)/i.test(`${out.stdout}\n${out.stderr}`)) {
        throw new Error(
          `Tenjin's Codex plugin could not be removed (codex plugin remove: ${out.stderr.trim().slice(0, 200)})`,
        );
      }
      await runCodex(['plugin', 'marketplace', 'remove', TENJIN_MARKETPLACE]);
      // Tenjin's record names Codex only for this step: a retry must not look for it again.
      await rm(join(ctx.dataDir, TENJIN_HOSTS_FILE), { force: true });
    }
    // Only the files Tenjin ships go: what the person added there stays.
    for (const folder of setup.folders) await removePluginFolder(folder.path, TENJIN_FOLDER_OWNER);
    for (const r of setup.records) {
      const out = await runClaude(
        binary!,
        ['plugin', 'uninstall', TENJIN_PLUGIN, '--scope', r.scope, '--json'],
        { env, cwd: r.projectPath ?? home },
      );
      const result = jsonResult(out.stdout);
      const ok =
        out.code === 0 &&
        (result === null || result.outcome === undefined || result.outcome === 'ok');
      if (!ok && result?.failureCode !== 'not_installed') {
        const why =
          typeof result?.message === 'string' ? result.message : out.stderr.trim().slice(0, 200);
        throw new Error(
          `Tenjin's plugin could not be removed from ${labelOf(r)} (claude plugin uninstall: ${why})`,
        );
      }
    }
  } catch (err) {
    // Tenjin may still run beside EverVerb: each rule and agent tool list already names both.
    throw new CliError(
      'REFUSED',
      `Tenjin was not fully replaced: ${(err instanceof Error ? err.message : String(err)).replace(/\.$/, '')}. EverVerb is set up beside it, and your permission rules and agents name both.`,
      { fix: AGAIN },
    );
  }

  // Tenjin's plugins are gone: what is left of it is tidied, never failing the run.
  if (setup.records.length > 0) {
    await runClaude(binary!, ['plugin', 'marketplace', 'remove', TENJIN_MARKETPLACE, '--json'], {
      env,
      cwd: home,
    });
  }
  await rm(join(ctx.dataDir, TENJIN_HOSTS_FILE), { force: true }).catch(() => undefined);
  for (const path of setup.launchers) await rm(path, { force: true }).catch(() => undefined);
  // A Tenjin process still running from its runtime (on Windows, the move
  // itself) keeps what it holds; that is left, never an error.
  if (setup.runtime !== null) {
    const { removeRuntime } = await import('../lib/runtime-activate');
    await removeRuntime(setup.runtime, { lockWaitMs: 10_000 }).catch(() => undefined);
  }
  const data = (installed.data ?? {}) as Record<string, unknown>;
  return {
    ...installed,
    data: {
      ...data,
      replacedTenjin: {
        claude: setup.targets.map(keyOf),
        codex: setup.codex,
      },
    },
    humanLines: [...(installed.humanLines ?? []), REPLACED_LINE],
  };
}

/**
 * `eververb install`'s own install step (`install`), then, where Tenjin is set
 * up, its replacement (`replace`, {@link replaceTenjin}). Claude Code's install
 * turns EverVerb on, so where Tenjin was off EverVerb goes off again, whatever
 * failed. That last step never throws: a run that got as far as removing Tenjin
 * already ran it, so a failure there follows an earlier one, and that earlier
 * error is the one to report.
 */
export async function installThenReplace(
  tenjin: TenjinSetup | null,
  install: () => Promise<CommandResult>,
  replace: (installed: CommandResult, tenjin: TenjinSetup) => Promise<CommandResult>,
): Promise<CommandResult> {
  try {
    const installed = await install();
    return tenjin === null ? installed : await replace(installed, tenjin);
  } finally {
    if (tenjin !== null) await offWhereTenjinOff(tenjin.off).catch(() => undefined);
  }
}
