import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { codexHome } from '../lib/codex-home';
import { markJobFolder, removeJobFolder } from './job-folders';
import {
  CLAUDE_WORKER_READABLE,
  CLAUDE_WORKER_SCRIPT_FOLDERS,
  CLAUDE_WORKER_SETTINGS,
  claudePrivatePaths,
  secretHomePaths,
} from './model-worker-privacy';

/** Only the owned conversation controller supplies native session identities. */
export type ClaudeWorkerSession = {
  sessionId?: string;
  resume?: string;
  onSession: (id: string) => Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Match native config discovery, including a defined, empty override. */
export function claudeWorkerConfigDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(cwd, (env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')).normalize('NFC'));
}

export async function prepareClaudeWorkerSession(
  owned: ClaudeWorkerSession | undefined,
  cwd: string,
) {
  if (!owned) return undefined;
  if (owned.sessionId !== undefined && owned.resume !== undefined)
    throw new Error('A Claude worker cannot create and resume a session together');
  const id = owned.resume ?? owned.sessionId ?? randomUUID();
  if (!UUID.test(id)) throw new Error('Invalid owned Claude worker session identity');
  if (typeof owned.onSession !== 'function')
    throw new Error('Owned Claude worker session observer is unavailable');
  const sessionId = id.toLowerCase();
  if (owned.resume !== undefined) {
    // The SDK metadata API resolves config relative to this process; the native
    // child resolves it relative to cwd. Never read a different session store.
    if (claudeWorkerConfigDir(cwd) !== claudeWorkerConfigDir(process.cwd()))
      throw new Error('Relative Claude config does not resolve to the owned session store');
    const info = await getSessionInfo(sessionId, { dir: cwd });
    if (
      !info ||
      info.sessionId.toLowerCase() !== sessionId ||
      typeof info.cwd !== 'string' ||
      (await realpath(info.cwd)) !== (await realpath(cwd))
    )
      throw new Error('Owned Claude worker history is missing or belongs to another workspace');
  }
  return {
    id: sessionId,
    query: owned.resume === undefined ? { sessionId } : { resume: sessionId },
    bind: async (observed: string) => {
      if (observed !== sessionId) throw new Error('Native Claude changed the owned worker session');
      await owned.onSession(sessionId);
    },
    assert: (observed: string) => {
      if (observed !== sessionId) throw new Error('Native Claude changed the owned worker session');
    },
  };
}

const JOB_TEMP_PREFIX = 'eververb-job-';

/**
 * A job's own temp folder, private to the user and removed by close. Named as the
 * worker's `CLAUDE_CODE_TMPDIR`, it holds Claude Code's temp root for this job, which is
 * the `$TMPDIR` of its commands and the scratchpad it is told of. `shared` is the temp
 * root every other Claude Code session of this user shares. `others` matches every job's
 * temp folder, this one's too, by each spelling of `/tmp`: another job's holds its
 * commands' output and the files it wrote, as written. The sandbox denies them and
 * re-allows this one (`allowRead` wins over `denyRead`).
 */
/** Every job's temp folder, by each spelling of `/tmp`: the patterns the sandbox denies, which need no setup of this job to be known. */
export async function jobTempPatterns(): Promise<string[]> {
  return [...new Set(['/tmp', await realpath('/tmp').catch(() => '/tmp')])].map((base) =>
    join(base, `${JOB_TEMP_PREFIX}*`),
  );
}

export async function prepareClaudeWorkerTemp(env: NodeJS.ProcessEnv = process.env) {
  const uid = process.getuid?.();
  if (uid === undefined || process.platform === 'win32') return undefined;
  // Under /tmp, not the macOS per-user temp folder: Claude Code makes sockets under it,
  // and falls back to the shared root when the path is too long for one.
  const directory = await realpath(await mkdtemp(`/tmp/${JOB_TEMP_PREFIX}`));
  markJobFolder(directory);
  // Claude Code names its temp root so (2.1.326) and checks that it is private.
  const scratchpad = join(directory, `claude-${uid}`);
  const close = async () => {
    await removeJobFolder(directory);
  };
  await mkdir(scratchpad, { mode: 0o700 }).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  const shared = await Promise.all(
    sharedTempBases(env).flatMap((base) => [
      join(base, `claude-${uid}`),
      realpath(base).then(
        (real) => join(real, `claude-${uid}`),
        () => join(base, `claude-${uid}`),
      ),
    ]),
  );
  const others = await jobTempPatterns();
  return {
    directory,
    scratchpad,
    shared: [...new Set(shared)],
    others,
    close,
  };
}

/** Where Claude Code makes the temp root that this user's sessions share. */
function sharedTempBases(env: NodeJS.ProcessEnv): string[] {
  return [...new Set(['/tmp', env.CLAUDE_CODE_TMPDIR || '/tmp'])];
}

/**
 * THE PARENT SESSION'S OWN TEMP FOLDER. Claude Code keeps a session's temp files in
 * `<shared root>/<project>/<session id>`, with its scratchpad in the `scratchpad` folder
 * there, and a native subagent of the session reads and writes them. The sandbox closes the
 * shared root to a worker; the worker's settings open the parent's own folder again.
 *
 * The folder is found by the session id, never by a name worked out from a path: an entry of
 * the shared root is taken only where `<entry>/<session id>` is a real folder of this user.
 * Each step is checked with `lstat`, so a link at the root, at a project folder, at the
 * session folder or at its scratchpad opens nothing, and every path returned is a real path.
 * A session id that is not a UUID finds nothing. A folder that does not exist yet is not
 * made. Windows has no shared root of this kind: it finds nothing.
 */
export async function parentSessionTemp(
  sessionId: string | undefined,
  {
    env = process.env,
    uid = process.getuid?.(),
    roots,
  }: { env?: NodeJS.ProcessEnv; uid?: number; roots?: readonly string[] } = {},
): Promise<{ folders: string[]; scratchpads: string[] }> {
  const found = { folders: [] as string[], scratchpads: [] as string[] };
  if (uid === undefined || process.platform === 'win32') return found;
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return found;
  const owned = async (path: string) => {
    const stats = await lstat(path).catch(() => undefined);
    return stats !== undefined && stats.isDirectory() && stats.uid === uid;
  };
  const shared =
    roots ??
    (await Promise.all(
      sharedTempBases(env).map(async (base) =>
        join(await realpath(base).catch(() => base), `claude-${uid}`),
      ),
    ));
  for (const root of new Set(shared)) {
    // The root itself must be a real folder of this user, as Claude Code requires of it.
    if (!(await owned(root)) || (await realpath(root).catch(() => undefined)) !== root) continue;
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      // A link to a folder is not a directory entry here.
      if (!entry.isDirectory()) continue;
      const folder = join(root, entry.name, sessionId);
      if (!(await owned(folder))) continue;
      found.folders.push(folder);
      const scratchpad = join(folder, 'scratchpad');
      if (await owned(scratchpad)) found.scratchpads.push(scratchpad);
    }
  }
  return found;
}

/** Whether `path` is `root` or lies inside it. */
export function pathWithin(root: string, path: string): boolean {
  const way = relative(root, path);
  return way === '' || (!way.startsWith('..') && !isAbsolute(way));
}

/** Whether one path is the other or lies inside it, either way round. */
export function pathsOverlap(a: string, b: string): boolean {
  return pathWithin(a, b) || pathWithin(b, a);
}

/** Tool restrictions do not change native SDK transcript/config access. */
export async function claudeWorkerPrivatePaths(
  dataDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  settingsEnv: Record<string, string> = {},
  native: {
    workingDirectories?: readonly string[];
    sources?: readonly { source: string; path?: string }[];
  } = {},
) {
  const home = homedir();
  const sources = (native.sources ?? [])
    .filter((source) => typeof source.path === 'string' && source.path.length > 0)
    .map((source) => ({ source: source.source, path: resolve(cwd, source.path!) }));
  const working = [
    resolve(cwd),
    ...(native.workingDirectories ?? []).map((root) => resolve(cwd, root)),
  ];
  const roots = new Set([
    ...working,
    ...sources
      .filter(
        (source) =>
          ['project', 'local'].includes(source.source) &&
          basename(dirname(source.path)) === '.claude',
      )
      .map((source) => dirname(dirname(source.path))),
  ]);
  const paths = [
    resolve(dataDir),
    ...sources.map((source) => source.path),
    ...[...roots].flatMap((root) => [
      join(root, '.claude', 'settings.json'),
      join(root, '.claude', 'settings.local.json'),
      join(root, '.mcp.json'),
    ]),
    ...secretHomePaths(home),
    join(home, '.codex', 'auth.json'),
    ...[env, { ...env, ...settingsEnv }].flatMap((source) => {
      const config = claudeWorkerConfigDir(cwd, source);
      const secure = source.CLAUDE_SECURESTORAGE_CONFIG_DIR;
      return [
        resolve(cwd, codexHome(home, source), 'auth.json'),
        ...claudePrivatePaths(config),
        resolve(
          cwd,
          (secure === undefined ? config : secure || join(home, '.claude')).normalize('NFC'),
          '.credentials.json',
        ),
      ];
    }),
  ];
  // Session transcripts, memory, prompt history, the user's settings files and each
  // working directory's own `.claude/settings.json` stay readable, as for a native
  // subagent. A repository's `settings.local.json` and `.mcp.json` stay closed, and so
  // does a project settings file outside the working directories.
  const configs = [
    ...new Set(
      [env, { ...env, ...settingsEnv }].map((source) => claudeWorkerConfigDir(cwd, source)),
    ),
  ];
  const opened = [
    ...new Set([
      ...configs.flatMap((config) => CLAUDE_WORKER_READABLE.map((name) => join(config, name))),
      ...configs.flatMap((config) => CLAUDE_WORKER_SETTINGS.map((name) => join(config, name))),
      ...working.map((root) => join(root, '.claude', 'settings.json')),
    ]),
  ];
  // PROTECTION WINS OVER OPENNESS. The opened names are taken out of the protected set by
  // their own spelling only. One that is a link to, into or over anything protected (a
  // `history.jsonl` linked to the credentials file) stays closed with its target: opening
  // a path by where it resolves would hand the worker the file the link points at.
  const closed = paths.filter((path) => !opened.includes(path));
  const guarded = [
    ...new Set([
      ...closed,
      ...(await Promise.all(closed.map((path) => realpath(path).catch(() => path)))),
    ]),
  ];
  const overlaps = pathsOverlap;
  const resolved = await Promise.all(
    opened.map(async (path) => [path, await realpath(path).catch(() => path)] as const),
  );
  const safe = resolved.filter(
    (spellings) => !spellings.some((path) => guarded.some((kept) => overlaps(path, kept))),
  );
  const readable = [...new Set(safe.flat())];
  const refused = resolved.filter((spellings) => !safe.includes(spellings)).flat();
  const protectedPaths = [...new Set([...guarded, ...refused])];
  // The folders of personal skills and installed plugins. Claude Code's file tools read a
  // skill's files there, and its sandbox lets a command read them, but the read block asks
  // about a command that hands one to a program (`node <skill>/scripts/x.mjs`), which nobody
  // answers in auto mode. Listed as read exceptions, with a Read rule where nobody is asked,
  // such a command goes to the mode's own judgment, as a native subagent's does. This opens
  // no write, and a folder that is or leads into anything protected stays closed.
  const scriptSpellings = await Promise.all(
    configs
      .flatMap((config) => CLAUDE_WORKER_SCRIPT_FOLDERS.map((name) => join(config, ...name)))
      .map(async (path) => [path, await realpath(path).catch(() => path)] as const),
  );
  // LINKED SKILLS AND PLUGINS. A skill that `npx skills add` installed is a link in the skills
  // folder to `~/.agents/skills/<name>`, and the skills folder itself can be a link. The read
  // block and the sandbox judge where a link leads, so the folder a link leads to is opened
  // the same way, and the sandbox reads it again (`scriptTargets`). Only that folder: never
  // its parent, never a file. A target stays closed when it is too wide (`tooWide`) or when
  // it is, holds or lies in anything protected.
  const tooWide = (path: string) =>
    path.split(/[\\/]/).filter(Boolean).length < 2 ||
    [home, ...configs, ...working].some((held) => pathWithin(path, held));
  const keptClosed = (path: string) =>
    tooWide(path) || protectedPaths.some((kept) => overlaps(path, kept));
  const keptFolders = scriptSpellings.filter(
    ([path, real]) =>
      !protectedPaths.some((kept) => overlaps(path, kept)) && (real === path || !keptClosed(real)),
  );
  const scriptTargets = [
    ...new Set([
      ...keptFolders.filter(([path, real]) => real !== path).map(([, real]) => real),
      ...(await Promise.all(keptFolders.map(([, real]) => linkedFolders(real)))).flat(),
    ]),
  ].filter((target) => !keptClosed(target));
  const scripts = [...new Set([...keptFolders.flat(), ...scriptTargets])];
  // Native permission rules use // for an absolute filesystem pattern.
  const rules = (path: string, tools: readonly string[]) => {
    const absolute = `//${path.replaceAll('\\', '/').replace(/^\/+/, '')}`;
    return tools.flatMap((tool) => [`${tool}(${absolute})`, `${tool}(${absolute}/**)`]);
  };
  const deny = [
    ...protectedPaths.flatMap((path) => rules(path, ['Read', 'Edit', 'Write'])),
    ...readable.flatMap((path) => rules(path, ['Edit', 'Write'])),
  ];
  return {
    paths: protectedPaths,
    deny,
    readable,
    scripts,
    scriptTargets,
  };
}

/** The folders that the links directly in `folder` lead to; a link to a file or nowhere gives none. */
async function linkedFolders(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const targets = await Promise.all(
    entries
      .filter((entry) => entry.isSymbolicLink())
      .map(async (entry) => {
        const target = await realpath(join(folder, entry.name)).catch(() => undefined);
        if (target === undefined) return [];
        const stats = await stat(target).catch(() => undefined);
        return stats?.isDirectory() ? [target] : [];
      }),
  );
  return targets.flat();
}
