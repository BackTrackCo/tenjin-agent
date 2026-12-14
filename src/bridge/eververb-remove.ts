import { createHash } from 'node:crypto';
import { lstat, mkdir, opendir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandContext } from '../context';
import { writeFileAtomic } from '../lib/atomic-json';
import { agentToolLists } from '../router/agent-tools';
import { claudeConfigDir } from '../router/claude-cli';

/**
 * THE MOVE TO EVERVERB, PART THREE, once EverVerb's doctor passed: Tenjin's
 * plugin, hooks, permission rules, skills folder and launcher removed through
 * `tenjin uninstall --all`'s own code, with Tenjin's runtime kept (a session
 * still open runs from it) and the wallet and data kept as the backup. Then
 * every tool name the person wrote for Tenjin's router is renamed to
 * EverVerb's, so no allow or deny rule is lost.
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

export async function removeTenjin(
  ctx: CommandContext,
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const [{ recordedHosts, uninstallEach }, uninstall, { runCodexUninstall }] = await Promise.all([
    import('../router/hosts'),
    import('../router/uninstall'),
    import('../router/codex-install'),
  ]);
  const hosts = await recordedHosts({}, ctx.dataDir);
  await uninstallEach(
    hosts,
    ctx.dataDir,
    { kind: 'all' },
    async (host) =>
      host === 'codex'
        ? runCodexUninstall({}, ctx)
        : uninstall.runRouterUninstall({ target: { kind: 'all' } }, ctx, { homeDir: home, env }),
    {
      // The launchers go; the runtime stays, for the sessions still running on it.
      remove: () =>
        uninstall.removeRuntimeAndLaunchers(ctx.dataDir, home, {
          removeRuntime: async () => ({ removed: false, left: [] }),
        }),
      claudeLeft: () => uninstall.claudeInstallsLeft(ctx, { homeDir: home, env }),
      keptFor: (users) => uninstall.runtimeKeptFor(ctx.dataDir, home, users),
    },
  );
}

const OLD_SERVER = 'mcp__plugin_tenjin_router';
const NEW_SERVER = 'mcp__plugin_eververb_router';
const MAX_FILE_BYTES = 256 * 1024;
/** The entries one agents folder may hold for the move to check it whole: far past any real collection. */
export const MAX_ENTRIES = 5_000;

/** A tool name or rule for Tenjin's router, as EverVerb's router names it; any other is unchanged. */
export function renameTool(entry: string): string {
  return entry.startsWith(OLD_SERVER) ? NEW_SERVER + entry.slice(OLD_SERVER.length) : entry;
}

/** One file the rename changed: its first bytes are kept beside the move's records, for undo. */
export interface RewrittenFile {
  path: string;
  backup: string;
  /** sha256 of what was written: undo puts the original back only over exactly that. */
  written: string;
}

/** A user file the rename cannot change safely: the move fails and doctor names it. */
export class UnsafeRewrite extends Error {
  constructor(readonly path: string) {
    super(
      `${path} names Tenjin's router tools in a form this cannot rewrite safely; rename them to ${NEW_SERVER} by hand`,
    );
  }
}

/**
 * An agents folder too big to check whole: a definition the scan never read
 * could keep a denial of Tenjin's tool, which would no longer deny EverVerb's.
 * The move fails and doctor names it.
 */
export class TooManyAgentFiles extends Error {
  constructor(readonly dir: string) {
    super(
      `${dir} has more than ${MAX_ENTRIES} entries, more than the move checks for Tenjin's router tools; rename them to ${NEW_SERVER} by hand, and bring the folder to ${MAX_ENTRIES} entries or fewer so the move can check it`,
    );
  }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** Every `.md` under an agents folder, bounded, with no symlink followed; throws past the bound. */
async function agentFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  let entries = 0;
  const walk = async (current: string): Promise<void> => {
    const opened = await opendir(current).catch(() => null);
    if (opened === null) return;
    for await (const entry of opened) {
      // Leaving the loop closes the folder.
      if (++entries > MAX_ENTRIES) throw new TooManyAgentFiles(dir);
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push(path);
    }
  };
  if ((await lstat(dir).catch(() => null))?.isDirectory() === true) await walk(dir);
  return found;
}

/**
 * An agent definition with the router's tool names renamed in its frontmatter
 * and nowhere else, or null when it names none there. Throws when the
 * frontmatter cannot be read exactly, or the rename would change anything but
 * those names: a denial missed here would give a subagent the tool.
 */
export function renameInAgent(path: string, text: string): string | null {
  const lines = text.split(/(?<=\n)/);
  const open = lines.findIndex((l) => l.trim().length > 0);
  if (open === -1 || lines[open]?.trim() !== '---') return null;
  const end = lines.findIndex((l, i) => i > open && l.trim() === '---');
  if (end === -1) return null;
  const head = lines.slice(open + 1, end).join('');
  if (!head.includes(OLD_SERVER)) return null;
  const before = agentToolLists(text);
  if (before === null) throw new UnsafeRewrite(path);
  const next = [
    ...lines.slice(0, open + 1),
    head.split(OLD_SERVER).join(NEW_SERVER),
    ...lines.slice(end),
  ].join('');
  const after = agentToolLists(next);
  const same = (a?: string[], b?: string[]) => JSON.stringify(a) === JSON.stringify(b);
  if (
    after === null ||
    !same(after.tools, before.tools?.map(renameTool)) ||
    !same(after.disallowedTools, before.disallowedTools?.map(renameTool))
  ) {
    throw new UnsafeRewrite(path);
  }
  return next;
}

/** A settings file's permission rules with the router's tool names renamed, or null when none name it. */
export function renameInSettings(path: string, text: string): string | null {
  if (!text.includes(OLD_SERVER)) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UnsafeRewrite(path);
  }
  const permissions = (json as { permissions?: unknown } | null)?.permissions;
  if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) {
    return null;
  }
  let changed = false;
  const next: Record<string, unknown> = { ...(permissions as Record<string, unknown>) };
  for (const key of ['allow', 'deny', 'ask']) {
    const list = next[key];
    if (!Array.isArray(list)) continue;
    next[key] = list.map((rule: unknown) => {
      if (typeof rule !== 'string') return rule;
      const renamed = renameTool(rule);
      if (renamed !== rule) changed = true;
      return renamed;
    });
  }
  if (!changed) return null;
  return `${JSON.stringify({ ...(json as object), permissions: next }, null, 2)}\n`;
}

/** The agent folders and settings files of the user and of each project. */
function places(home: string, projects: readonly string[], env: NodeJS.ProcessEnv) {
  const config = claudeConfigDir(env, home);
  return {
    agentDirs: [join(config, 'agents'), ...projects.map((p) => join(p, '.claude', 'agents'))],
    settings: [
      join(config, 'settings.json'),
      ...projects.flatMap((p) => [
        join(p, '.claude', 'settings.json'),
        join(p, '.claude', 'settings.local.json'),
      ]),
    ],
  };
}

/**
 * Rename the router's tool names in every agent definition and permission
 * rule the person wrote, at user scope and in each project. Each changed file
 * is backed up under `backups` first and reported through `onWritten` before
 * the next one, so a failure part way is undone file by file.
 */
export async function renameToolNames(
  home: string,
  projects: readonly string[],
  env: NodeJS.ProcessEnv,
  backups: string,
  onWritten: (file: RewrittenFile) => Promise<void>,
): Promise<void> {
  const { agentDirs, settings } = places(home, projects, env);
  const jobs: { path: string; rename: (path: string, text: string) => string | null }[] = [];
  for (const dir of agentDirs) {
    for (const path of await agentFiles(dir)) jobs.push({ path, rename: renameInAgent });
  }
  for (const path of settings) jobs.push({ path, rename: renameInSettings });
  // Every file is checked before any is written: one that cannot be renamed safely writes nothing.
  const planned: { path: string; text: string; next: string }[] = [];
  for (const { path, rename } of jobs) {
    const info = await stat(path).catch(() => null);
    if (info === null || !info.isFile()) continue;
    if (info.size > MAX_FILE_BYTES) throw new UnsafeRewrite(path);
    const text = await readFile(path, 'utf8');
    const next = rename(path, text);
    if (next !== null) planned.push({ path, text, next });
  }
  await mkdir(backups, { recursive: true, mode: 0o700 });
  for (const { path, text, next } of planned) {
    const backup = join(backups, `${sha(path)}.orig`);
    await writeFileAtomic(backup, text, { mode: 0o600 });
    const mode = (await stat(path)).mode & 0o777 || 0o644;
    // A file changed since it was read is refused, never overwritten.
    if ((await readFile(path, 'utf8')) !== text) throw new UnsafeRewrite(path);
    await writeFileAtomic(path, next, { mode });
    await onWritten({ path, backup, written: sha(next) });
  }
}

/** Undo: each renamed file back as it was, where it still holds exactly what the rename wrote. */
export async function restoreToolNames(files: readonly RewrittenFile[]): Promise<string[]> {
  const left: string[] = [];
  for (const { path, backup, written } of files) {
    const now = await readFile(path, 'utf8').catch(() => null);
    const original = await readFile(backup, 'utf8').catch(() => null);
    if (now === null || original === null || sha(now) !== written) {
      left.push(path);
      continue;
    }
    const mode = (await stat(path)).mode & 0o777 || 0o644;
    await writeFileAtomic(path, original, { mode }).catch(() => left.push(path));
  }
  return left;
}
