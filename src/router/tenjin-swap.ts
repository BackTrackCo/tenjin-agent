import { constants, existsSync } from 'node:fs';
import { access, lstat, opendir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../../package.json';
import { persistRouterProject } from '../commands/config';
import type { CommandContext, CommandResult } from '../context';
import { writeFileAtomic } from '../lib/atomic-json';
import { resolveCodex } from '../lib/codex-bin';
import { codexHome } from '../lib/codex-home';
import { loadRawConfig } from '../lib/config';
import { CliError } from '../lib/errors';
import { launcherDir, tilde } from '../lib/paths';
import type { RuntimeSetup, setupRuntime } from '../lib/runtime';
import { atLeast } from '../lib/version-order';
import { claudeConfigDir, findClaudeBinary, jsonResult, runClaude } from './claude-cli';
import type { ClaudeBinary } from './claude-cli';
import { codexVersion } from './codex-host';
import type { CodexRun } from './codex-install';
import { recordInstalledHost } from './hosts';
import { runtimeLaunch } from './install';
import { PLUGIN_ID, TOOL_PREFIX, type Harness } from './names';
import { CODEX_MCP_HOOKS_VERSION } from './plugin-files';
import { inspectPluginFolder, removePluginFolder, type FolderOwner } from './plugin-folder';
import { recordedInstalls, registerPlugin, type InstallRecord } from './plugin-registration';

/**
 * EVERVERB TAKES OVER FROM TENJIN. EverVerb shares Tenjin's data folder, wallet,
 * keychain entries and `TENJIN_*` variables, so nothing moves. `eververb install`
 * first checks what Tenjin set up ({@link checkTenjin}), before it writes
 * anything, and after its own install ({@link replaceTenjin}):
 *
 *   1. sets EverVerb up for the same agents, scopes and projects, and checks each;
 *   2. renames Tenjin's router tools to EverVerb's in the settings files and agent
 *      definitions of the user and of every project Claude Code knows;
 *   3. removes Tenjin's plugins, then its marketplace entries, launcher, runtime
 *      and program files, and never the shared data. A global npm `tenjin-cli`
 *      is named, never removed.
 *
 * What would refuse every time (no `claude` or `codex` to remove Tenjin's plugin
 * with, a file the rename cannot write) refuses before anything is written. A
 * later failure leaves Tenjin's plugins in place, with the permission rules
 * naming both Tenjin's tools and EverVerb's. Nothing asks: a run with no
 * terminal (Tenjin's own move runs `eververb install` that way) does the same.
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
/** Tenjin's update cache and plugin stamp in the shared data dir: its program's files, not the person's. */
const TENJIN_PROGRAM_FILES = ['update-check.json', join('alive', 'plugin-loaded.json')];
const NPM_TENJIN = /node_modules[\\/]tenjin-cli[\\/]/;
/** The entries one agents folder may hold for the rename to check it whole. */
const MAX_AGENT_ENTRIES = 5_000;

export const REPLACED_LINE =
  'Replaced Tenjin with EverVerb. Your wallet, balance and settings stay the same.';
const NPM_LINE =
  "Tenjin's npm package is still installed. Remove it with `npm uninstall -g tenjin-cli`.";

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
  /** The settings files and agent definitions that name Tenjin's tools, links resolved. */
  files: string[];
}

class SwapRefused extends Error {
  constructor(
    why: string,
    readonly fix: string,
  ) {
    super(why);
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
  let entries = 0;
  const walk = async (current: string): Promise<void> => {
    const opened = await opendir(current).catch(() => null);
    if (opened === null) return;
    for await (const entry of opened) {
      if (entry.name === '.git') continue;
      if (++entries > MAX_AGENT_ENTRIES) {
        throw new SwapRefused(
          `${dir} holds more than ${MAX_AGENT_ENTRIES} entries, too many to check for Tenjin's tool names`,
          `Move entries out of ${dir} until it holds ${MAX_AGENT_ENTRIES} or fewer, then run \`eververb install\` again.`,
        );
      }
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

/** The files that name Tenjin's tools, each once by its real path; refuses one this cannot write. */
async function filesToRename(
  env: NodeJS.ProcessEnv,
  home: string,
  projects: readonly string[],
): Promise<string[]> {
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
  const files = new Set<string>();
  for (const candidate of candidates) {
    const path = await realpath(candidate).catch(() => null);
    if (path === null || files.has(path)) continue;
    if ((await stat(path).catch(() => null))?.isFile() !== true) continue;
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null || !text.includes(TENJIN_TOOLS)) continue;
    const writable = await Promise.all(
      [path, dirname(path)].map((p) =>
        access(p, constants.W_OK).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (writable.includes(false)) {
      throw new SwapRefused(
        `${path} names Tenjin's tools and cannot be written`,
        `Rename ${TENJIN_TOOLS} to ${TOOL_PREFIX} in ${path} by hand, or make it writable, then run \`eververb install\` again.`,
      );
    }
    if (!path.endsWith('.json') && uneditableList(text)) {
      throw new SwapRefused(
        `${path} names Tenjin's tools in a \`tools\` or \`disallowedTools\` list written with a comment, in quotes or over several lines, which this cannot edit`,
        `Write that list on one line or as \`- item\` lines, with no comment and no quotes, then run \`eververb install\` again.`,
      );
    }
    files.add(path);
  }
  return [...files];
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
    // An older Codex skips EverVerb's plugin without an error.
    const version = codexNamed && codexRuns ? await codexVersion(env, platform) : null;
    if (version !== null && !atLeast(version, CODEX_MCP_HOOKS_VERSION)) {
      throw new SwapRefused(
        `Codex ${version} is too old for EverVerb's Codex plugin, which needs Codex ${CODEX_MCP_HOOKS_VERSION} or later`,
        `Update Codex to ${CODEX_MCP_HOOKS_VERSION} or later, then run \`eververb install\` again.`,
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
      files: await filesToRename(env, home, projects),
    };
  } catch (err) {
    if (err instanceof SwapRefused) throw refusedBefore(err);
    throw err;
  }
}

interface Renamed {
  path: string;
  text: string;
  next: string;
  mode: number;
}

/** Tenjin's router tool names renamed to EverVerb's in each file; returns what each held. */
async function renameToolNames(files: readonly string[]): Promise<Renamed[]> {
  const written: Renamed[] = [];
  try {
    for (const path of files) {
      const text = await readFile(path, 'utf8').catch(() => null);
      if (text === null || !text.includes(TENJIN_TOOLS)) continue;
      const renamed = text.split(TENJIN_TOOLS).join(TOOL_PREFIX);
      const file = {
        path,
        text,
        next:
          (path.endsWith('.json') ? oneOfEach(renamed) : editAgentLists(renamed, once)) ?? renamed,
        mode: (await stat(path)).mode & 0o777 || 0o644,
      };
      await writeFileAtomic(path, file.next, { mode: file.mode });
      written.push(file);
    }
  } catch (err) {
    await putBack(written);
    throw err;
  }
  return written;
}

/**
 * A settings file's permission rules with each rule once, or null when none
 * repeats: a retry after a failure renames Tenjin's rule into a second copy of
 * the EverVerb rule the failure added beside it.
 */
function oneOfEach(text: string): string | null {
  const json = settingsJson(text);
  const permissions = json?.permissions;
  if (!isRecord(permissions)) return null;
  let changed = false;
  const next: Record<string, unknown> = { ...permissions };
  for (const key of ['allow', 'deny', 'ask']) {
    const list = next[key];
    if (!Array.isArray(list)) continue;
    const once = list.filter((rule, i) => typeof rule !== 'string' || list.indexOf(rule) === i);
    if (once.length === list.length) continue;
    next[key] = once;
    changed = true;
  }
  return changed ? `${JSON.stringify({ ...json, permissions: next }, null, 2)}\n` : null;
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
/** Each entry once: a retry renames Tenjin's entry into a copy of EverVerb's beside it. */
const once = (entries: string[]): string[] => entries.filter((e, i) => entries.indexOf(e) === i);
/** EverVerb's entry beside each of Tenjin's, while both plugins can run. */
const withEverVerb = (entries: string[]): string[] =>
  entries.flatMap((e) =>
    e.startsWith(TENJIN_TOOLS) && !entries.includes(asEverVerb(e)) ? [e, asEverVerb(e)] : [e],
  );
const unquote = (v: string): string => (/^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v);
const same = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * An agent file with each `tools:` and `disallowedTools:` list in its
 * frontmatter rewritten by `edit`, or null when none changes. A list is one
 * line, bracketed or not, or `- item` lines, as `agent-tools.ts` reads them;
 * each entry kept is written back as it was, and a line with a comment is
 * left alone.
 */
function editAgentLists(text: string, edit: (entries: string[]) => string[]): string | null {
  const lines = text.split('\n');
  const bare = (line: string): string => line.replace(/\r$/, '');
  if (bare(lines[0] ?? '').trim() !== '---') return null;
  let changed = false;
  for (let i = 1; i < lines.length && bare(lines[i]!).trim() !== '---'; i++) {
    const field = /^(tools|disallowedTools)(\s*:\s*)(.*?)\s*$/.exec(bare(lines[i]!));
    if (field === null) continue;
    const [, key, colon, value] = field as unknown as [string, string, string, string];
    const cr = lines[i]!.endsWith('\r') ? '\r' : '';
    if (value !== '') {
      if (/\s#/.test(` ${value}`)) continue;
      const bracketed = value.startsWith('[') && value.endsWith(']');
      const raws = ((bracketed ? value.slice(1, -1) : value).match(/(?:[^,(]|\([^()]*\))+/g) ?? [])
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const values = raws.map(unquote);
      const next = edit(values);
      if (same(next, values)) continue;
      const list = next.map((v) => raws[values.indexOf(v)] ?? v).join(', ');
      lines[i] = `${key}${colon}${bracketed ? `[${list}]` : list}${cr}`;
      changed = true;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && /^\s*-\s+\S/.test(bare(lines[end]!))) end++;
    const items = lines.slice(i + 1, end);
    const parsed = items.map((line) => /^(\s*-\s+)(.*?)\s*$/.exec(bare(line))!);
    const values = parsed.map((m) => unquote(m[2]!));
    const next = edit(values);
    if (items.length === 0 || same(next, values)) continue;
    const prefix = parsed[0]![1]!;
    const itemCr = items[0]!.endsWith('\r') ? '\r' : '';
    const written = next.map((v) => items[values.indexOf(v)] ?? `${prefix}${v}${itemCr}`);
    lines.splice(i + 1, items.length, ...written);
    i += written.length;
    changed = true;
  }
  return changed ? lines.join('\n') : null;
}

/**
 * Whether an agent file names Tenjin's tools in a `tools` or `disallowedTools`
 * value that {@link editAgentLists} cannot edit: a one-line value with a
 * comment or in quotes, a value that goes on over more lines (a bracketed
 * list), or an entry past a comment among `- item` lines. After a failed swap
 * such a list would name only one of the two routers.
 */
function uneditableList(text: string): boolean {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines[0]?.trim() !== '---') return false;
  for (let i = 1; i < lines.length && lines[i]!.trim() !== '---'; i++) {
    const value = /^(?:tools|disallowedTools)\s*:\s*(.*?)\s*$/.exec(lines[i]!)?.[1];
    if (value === undefined) continue;
    // The value's lines run on to the next key or the end of the frontmatter.
    let end = i + 1;
    while (end < lines.length && lines[end]!.trim() !== '---' && !/^[^\s#\-\]]/.test(lines[end]!))
      end++;
    if (!lines.slice(i, end).some((line) => line.includes(TENJIN_TOOLS))) continue;
    let read = i + 1;
    if (value === '') while (read < end && /^\s*-\s+\S/.test(lines[read]!)) read++;
    const past = lines.slice(read, end).filter((line) => !/^\s*(#|$)/.test(line));
    if (value === '' ? past.some((line) => line.includes(TENJIN_TOOLS)) : past.length > 0)
      return true;
    if (/^['"#]|\s#/.test(value)) return true;
  }
  return false;
}

/** Each renamed file as it was, where it still holds exactly what the rename wrote. */
async function putBack(files: readonly Renamed[]): Promise<void> {
  for (const { path, text, next, mode } of files) {
    if ((await readFile(path, 'utf8').catch(() => null)) !== next) continue;
    await writeFileAtomic(path, text, { mode }).catch(() => undefined);
  }
}

/**
 * A settings file's permission rules with EverVerb's name added beside each of
 * Tenjin's, or null when none needs it: after a failure both routers can be
 * set up, and a rule must hold for both.
 */
function withBoth(text: string): string | null {
  const json = settingsJson(text);
  const permissions = json?.permissions;
  if (!isRecord(permissions)) return null;
  let changed = false;
  const next: Record<string, unknown> = { ...permissions };
  for (const key of ['allow', 'deny', 'ask']) {
    const list = next[key];
    if (!Array.isArray(list)) continue;
    const out: unknown[] = [];
    for (const rule of list) {
      out.push(rule);
      if (typeof rule !== 'string' || !rule.startsWith(TENJIN_TOOLS)) continue;
      const renamed = asEverVerb(rule);
      if (!list.includes(renamed)) {
        out.push(renamed);
        changed = true;
      }
    }
    next[key] = out;
  }
  return changed ? `${JSON.stringify({ ...json, permissions: next }, null, 2)}\n` : null;
}

/** Settings rules and agent tool lists naming EverVerb's tool beside each of Tenjin's. */
async function coverBoth(files: readonly string[]): Promise<void> {
  for (const path of files) {
    const text = await readFile(path, 'utf8').catch(() => null);
    const next =
      text === null
        ? null
        : path.endsWith('.json')
          ? withBoth(text)
          : editAgentLists(text, withEverVerb);
    if (next === null) continue;
    const mode = ((await stat(path).catch(() => null))?.mode ?? 0o644) & 0o777 || 0o644;
    await writeFileAtomic(path, next, { mode }).catch(() => undefined);
  }
}

/**
 * A project's Claude Code settings without the entry for Tenjin's marketplace
 * where it points into Tenjin's runtime. `claude plugin marketplace remove`
 * clears only the user's settings, and from a project finds no marketplace.
 */
async function dropMarketplace(project: string, runtime: string): Promise<void> {
  for (const name of ['settings.local.json', 'settings.json']) {
    // Written through a link, so settings shared from elsewhere stay shared.
    const path = await realpath(join(project, '.claude', name)).catch(() => null);
    if (path === null) continue;
    const text = await readFile(path, 'utf8').catch(() => null);
    const json = text === null ? null : settingsJson(text);
    const markets = json?.extraKnownMarketplaces;
    if (!isRecord(markets)) continue;
    const entry = markets[TENJIN_MARKETPLACE];
    const at = isRecord(entry) && isRecord(entry.source) ? entry.source.path : undefined;
    if (typeof at !== 'string') continue;
    const rel = relative(runtime, resolve(at));
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    delete markets[TENJIN_MARKETPLACE];
    const mode = ((await stat(path).catch(() => null))?.mode ?? 0o644) & 0o777 || 0o644;
    await writeFileAtomic(path, `${JSON.stringify(json, null, 2)}\n`, { mode }).catch(
      () => undefined,
    );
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
  const platform = deps.platform ?? process.platform;
  const { binary } = setup;
  const runCodex = deps.runCodex ?? defaultRunCodex;
  let renamed: Renamed[] = [];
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

    // 2. Every rule and agent naming Tenjin's tools names EverVerb's.
    renamed = await renameToolNames(setup.files);

    // 3. Tenjin's plugins go.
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
    // Tenjin may still run beside EverVerb: each permission rule and agent tool list names both.
    await putBack(renamed);
    await coverBoth(setup.files);
    throw new CliError(
      'REFUSED',
      `Tenjin was not fully replaced: ${err instanceof Error ? err.message : String(err)}. EverVerb is set up beside it, and your permission rules and agents name both.`,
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
  for (const target of setup.targets) {
    if (target.projectPath !== null) {
      await dropMarketplace(target.projectPath, join(ctx.dataDir, TENJIN_RUNTIME));
    }
  }
  for (const file of [TENJIN_HOSTS_FILE, ...TENJIN_PROGRAM_FILES]) {
    await rm(join(ctx.dataDir, file), { force: true }).catch(() => undefined);
  }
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
