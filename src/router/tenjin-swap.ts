import { existsSync } from 'node:fs';
import { lstat, opendir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../../package.json';
import { persistRouterProject } from '../commands/config';
import type { CommandContext, CommandResult } from '../context';
import { writeFileAtomic } from '../lib/atomic-json';
import { resolveCodex } from '../lib/codex-bin';
import { loadRawConfig } from '../lib/config';
import { CliError } from '../lib/errors';
import { launcherDir, tilde } from '../lib/paths';
import type { RuntimeSetup, setupRuntime } from '../lib/runtime';
import { claudeConfigDir, findClaudeBinary, jsonResult, runClaude } from './claude-cli';
import type { ClaudeBinary } from './claude-cli';
import type { CodexRun } from './codex-install';
import { recordInstalledHost } from './hosts';
import { runtimeLaunch } from './install';
import { TOOL_PREFIX, type Harness } from './names';
import { recordedInstalls, registerPlugin, type InstallRecord } from './plugin-registration';

/**
 * EVERVERB TAKES OVER FROM TENJIN. EverVerb shares Tenjin's data folder, wallet,
 * keychain entries and `TENJIN_*` variables, so nothing moves: `eververb install`
 * finds what Tenjin set up and, in this order,
 *
 *   1. sets EverVerb up for the same agents, scopes and projects, and checks each;
 *   2. renames Tenjin's router tools to EverVerb's in Claude Code's settings files
 *      and agent definitions, so no allow or deny rule is lost;
 *   3. removes Tenjin's plugins, then its launcher and runtime, and never the
 *      shared data. A global npm `tenjin-cli` is named, never removed.
 *
 * A failure before Tenjin's plugins are gone puts the renamed files back and
 * leaves Tenjin working. Nothing asks: a run with no terminal (Tenjin's own
 * move runs `eververb install` that way) does the same.
 *
 * Everything that knows Tenjin's names lives here, so this file goes when Tenjin
 * retires.
 */

const TENJIN_PLUGIN = 'tenjin@tenjin';
const TENJIN_MARKETPLACE = 'tenjin';
const TENJIN_PLUGIN_NAME = 'tenjin';
const TENJIN_OWNER_MARKER = 'tenjin-cli';
const TENJIN_FOLDER = 'tenjin-router';
const TENJIN_TOOLS = 'mcp__plugin_tenjin_router';
const TENJIN_LAUNCHER_MARKER = 'tenjin-runtime-launcher';
const TENJIN_HOSTS_FILE = 'installed-hosts.json';
const TENJIN_RUNTIME = 'runtime';
const NPM_TENJIN = /node_modules[\\/]tenjin-cli[\\/]/;
/** The entries one agents folder may hold for the rename to check it whole. */
export const MAX_AGENT_ENTRIES = 5_000;

export const REPLACED_LINE =
  'Replaced Tenjin with EverVerb. Your wallet, balance and settings stay the same.';
const NPM_LINE =
  "Tenjin's npm package is still installed. Remove it with `npm uninstall -g tenjin-cli`.";

export interface TenjinSwapDeps {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  findClaude?: (env: NodeJS.ProcessEnv) => ClaudeBinary | null;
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

interface TenjinSetup {
  /** Claude Code's records of Tenjin's plugin, in folders that still exist. */
  records: InstallRecord[];
  /** Tenjin's plugin folders, written where no `claude` ran. */
  folders: { target: InstallRecord; path: string }[];
  /** Every Claude Code scope and project Tenjin is set up for. */
  targets: InstallRecord[];
  codex: boolean;
  launchers: string[];
  runtime: string | null;
}

const keyOf = (r: InstallRecord): string => r.projectPath ?? 'user';
const labelOf = (r: InstallRecord): string =>
  r.projectPath === null ? 'Claude Code (user scope)' : `Claude Code (project ${r.projectPath})`;

async function isDir(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() === true;
}

/** Tenjin's own plugin folder: a real directory whose manifest names Tenjin and carries its marker. */
async function isTenjinFolder(dir: string): Promise<boolean> {
  if ((await lstat(dir).catch(() => null))?.isDirectory() !== true) return false;
  const manifest = await readFile(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')
    .then((raw) => JSON.parse(raw) as { name?: unknown; metadata?: unknown })
    .catch(() => null);
  const metadata = manifest?.metadata;
  return (
    manifest?.name === TENJIN_PLUGIN_NAME &&
    typeof metadata === 'object' &&
    metadata !== null &&
    TENJIN_OWNER_MARKER in metadata
  );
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

async function findTenjin(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): Promise<TenjinSetup> {
  const records: InstallRecord[] = [];
  for (const r of (await recordedInstalls(env, home, TENJIN_PLUGIN)) ?? []) {
    if (r.projectPath === null || (await isDir(r.projectPath))) records.push(r);
  }
  const projects = (await loadRawConfig(dataDir)).install?.routerProjects ?? [];
  const folders: TenjinSetup['folders'] = [];
  const user: InstallRecord = { scope: 'user', projectPath: null };
  for (const [target, path] of [
    [user, join(claudeConfigDir(env, home), 'skills', TENJIN_FOLDER)] as const,
    ...projects.map(
      (p) =>
        [{ scope: 'local', projectPath: p }, join(p, '.claude', 'skills', TENJIN_FOLDER)] as const,
    ),
  ]) {
    if (await isTenjinFolder(path)) folders.push({ target, path });
  }
  const targets = new Map<string, InstallRecord>();
  for (const r of [...records, ...folders.map((f) => f.target)]) targets.set(keyOf(r), r);
  const launchers: string[] = [];
  for (const name of ['tenjin', 'tenjin.cmd']) {
    const path = join(launcherDir(home), name);
    const entry = await lstat(path).catch(() => null);
    if (entry === null || !entry.isFile()) continue;
    const body = await readFile(path, 'utf8').catch(() => '');
    if (body.includes(TENJIN_LAUNCHER_MARKER)) launchers.push(path);
  }
  const runtime = join(dataDir, TENJIN_RUNTIME);
  return {
    records,
    folders,
    targets: [...targets.values()],
    // A Codex no longer on this machine has nothing to set up or remove.
    codex: (await tenjinHosts(dataDir)).includes('codex') && resolveCodex(env, platform) !== null,
    launchers,
    runtime: existsSync(runtime) ? runtime : null,
  };
}

const found = (s: TenjinSetup): boolean =>
  s.targets.length > 0 || s.codex || s.launchers.length > 0 || s.runtime !== null;

/** Every `.md` under an agents folder, `.git` skipped and no nested link followed; refuses past the bound. */
async function agentFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  let entries = 0;
  const walk = async (current: string): Promise<void> => {
    const opened = await opendir(current).catch(() => null);
    if (opened === null) return;
    for await (const entry of opened) {
      if (entry.name === '.git') continue;
      if (++entries > MAX_AGENT_ENTRIES) {
        throw new SwapRefused(
          `${dir} holds more than ${MAX_AGENT_ENTRIES} entries to check for Tenjin's tool names; rename ${TENJIN_TOOLS} to ${TOOL_PREFIX} there by hand`,
        );
      }
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
    }
  };
  await walk(dir);
  return files;
}

interface Renamed {
  path: string;
  text: string;
  mode: number;
}

/**
 * Tenjin's router tool names renamed to EverVerb's in the user's and each
 * project's settings files and agent definitions. Every file is read before
 * any is written, and a link is written through to its target. Returns what
 * each changed file held, to put back.
 */
async function renameToolNames(
  env: NodeJS.ProcessEnv,
  home: string,
  projects: readonly string[],
): Promise<Renamed[]> {
  const config = claudeConfigDir(env, home);
  const candidates = [
    join(config, 'settings.json'),
    ...projects.flatMap((p) => [
      join(p, '.claude', 'settings.json'),
      join(p, '.claude', 'settings.local.json'),
    ]),
  ];
  for (const dir of [
    join(config, 'agents'),
    ...projects.map((p) => join(p, '.claude', 'agents')),
  ]) {
    candidates.push(...(await agentFiles(dir)));
  }
  const planned = new Map<string, Renamed>();
  for (const candidate of candidates) {
    const path = await realpath(candidate).catch(() => null);
    if (path === null || planned.has(path)) continue;
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null || !text.includes(TENJIN_TOOLS)) continue;
    planned.set(path, { path, text, mode: (await stat(path)).mode & 0o777 || 0o644 });
  }
  const written: Renamed[] = [];
  try {
    for (const file of planned.values()) {
      await writeFileAtomic(file.path, file.text.split(TENJIN_TOOLS).join(TOOL_PREFIX), {
        mode: file.mode,
      });
      written.push(file);
    }
  } catch (err) {
    await putBack(written);
    throw err;
  }
  return written;
}

async function putBack(files: readonly Renamed[]): Promise<void> {
  for (const { path, text, mode } of files) {
    await writeFileAtomic(path, text, { mode }).catch(() => undefined);
  }
}

/** Is a `tenjin` on PATH npm's own, from a global `tenjin-cli`? */
async function npmTenjin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  const win = platform === 'win32';
  for (const dir of (env.PATH ?? '').split(win ? ';' : ':')) {
    if (dir.length === 0) continue;
    for (const name of win ? ['tenjin.cmd', 'tenjin'] : ['tenjin']) {
      const path = join(dir, name);
      const real = await realpath(path).catch(() => null);
      if (real === null) continue;
      if (NPM_TENJIN.test(real) || NPM_TENJIN.test(await readFile(path, 'utf8').catch(() => ''))) {
        return true;
      }
    }
  }
  return false;
}

class SwapRefused extends Error {}

const refused = (why: string): CliError =>
  new CliError(
    'REFUSED',
    `Tenjin was not replaced: ${why}. Tenjin stays set up and works as before.`,
    {
      fix: 'Run `eververb install` again.',
    },
  );

async function defaultRunCodex(args: string[]): Promise<CodexRun> {
  const { runCodex } = await import('./codex-install');
  return runCodex(args);
}

/**
 * After a non-refresh install: EverVerb takes over wherever Tenjin is set up.
 * `installed` is returned as it is where Tenjin is not, and with the
 * replacement's line and `replacedTenjin` added where it was. `done` names the
 * hosts the install itself just set up.
 */
export async function replaceTenjin(
  installed: CommandResult,
  ctx: CommandContext,
  done: readonly Harness[],
  deps: TenjinSwapDeps,
): Promise<CommandResult> {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const platform = deps.platform ?? process.platform;
  const setup = await findTenjin(ctx.dataDir, env, home, platform);
  if (!found(setup)) return installed;
  const binary = (deps.findClaude ?? findClaudeBinary)(env);
  const runCodex = deps.runCodex ?? defaultRunCodex;
  const projects = setup.targets.flatMap((t) => (t.projectPath === null ? [] : [t.projectPath]));
  let renamed: Renamed[] = [];
  try {
    if (setup.records.length > 0 && binary === null) {
      throw new SwapRefused(
        "Claude Code lists Tenjin's plugin, and no `claude` command was found to remove it",
      );
    }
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
        throw new SwapRefused(
          `EverVerb could not be set up for ${labelOf(target)}: ${plugin.reason ?? 'unknown reason'}`,
        );
      }
      if (target.projectPath !== null) {
        await persistRouterProject(ctx.dataDir, target.projectPath).catch(() => undefined);
      }
    }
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
      await recordInstalledHost(ctx.dataDir, 'codex', async () => false);
    }

    // 2. Every rule and agent naming Tenjin's tools names EverVerb's.
    renamed = await renameToolNames(env, home, [...projects, deps.cwd ?? process.cwd()]);

    // 3. Tenjin's plugins go; a failure here puts the renamed files back.
    if (setup.codex) {
      const out = await runCodex(['plugin', 'remove', TENJIN_PLUGIN, '--json']);
      if (out.code !== 0 && !/not (installed|found)/i.test(`${out.stdout}\n${out.stderr}`)) {
        throw new SwapRefused(
          `Tenjin's Codex plugin could not be removed (codex plugin remove: ${out.stderr.trim().slice(0, 200)})`,
        );
      }
      await runCodex(['plugin', 'marketplace', 'remove', TENJIN_MARKETPLACE]);
      // Tenjin's record names Codex only for this step: a retry must not look for it again.
      await rm(join(ctx.dataDir, TENJIN_HOSTS_FILE), { force: true });
    }
    for (const folder of setup.folders) await rm(folder.path, { recursive: true, force: true });
    for (const r of setup.records) {
      const out = await runClaude(
        binary!,
        ['plugin', 'uninstall', TENJIN_PLUGIN, '--scope', r.scope, '--json'],
        { env, cwd: r.projectPath ?? home },
      );
      const result = jsonResult(out.stdout);
      if (out.code !== 0 && result?.failureCode !== 'not_installed') {
        const why =
          typeof result?.message === 'string' ? result.message : out.stderr.trim().slice(0, 200);
        throw new SwapRefused(
          `Tenjin's plugin could not be removed from ${labelOf(r)} (claude plugin uninstall: ${why})`,
        );
      }
    }
  } catch (err) {
    await putBack(renamed);
    if (err instanceof SwapRefused) throw refused(err.message);
    throw refused(err instanceof Error ? err.message : String(err));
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
  // itself) keeps what it holds; that is left for later, never an error.
  let runtimeLeft: string[] = [];
  if (setup.runtime !== null) {
    const { removeRuntime } = await import('../lib/runtime-activate');
    runtimeLeft = await removeRuntime(setup.runtime, { lockWaitMs: 10_000 }).then(
      (r) => r.left,
      () => [setup.runtime!],
    );
  }
  const npm = await npmTenjin(env, platform);
  const data = (installed.data ?? {}) as Record<string, unknown>;
  return {
    ...installed,
    data: {
      ...data,
      replacedTenjin: {
        claude: setup.targets.map(keyOf),
        codex: setup.codex,
        renamed: renamed.map((f) => f.path),
        ...(runtimeLeft.length > 0 ? { runtimeLeft } : {}),
        ...(npm ? { npmPackage: 'tenjin-cli' } : {}),
      },
    },
    humanLines: [
      ...(installed.humanLines ?? []),
      REPLACED_LINE,
      ...(runtimeLeft.length > 0
        ? [`Delete ${tilde(setup.runtime!, home)} once Tenjin's last process exits.`]
        : []),
      ...(npm ? [NPM_LINE] : []),
    ],
  };
}
