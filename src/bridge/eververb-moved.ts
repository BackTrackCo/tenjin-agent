import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

/**
 * WHAT A TENJIN THAT HAS MOVED TO EVERVERB SAYS, in a session that was open
 * when it moved, and how an npm install's move finishes: node built-ins only,
 * since every routing leg asks it first.
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

/** What the person is told, once, and what the agent is told in a session open when it moved. */
export const MOVED_LINE = 'Tenjin is now EverVerb. Use `eververb`.';

/**
 * What an install with no runtime of its own (npm's global install) is told
 * once its data is copied: EverVerb is the person's to install, the way they
 * installed Tenjin. Tenjin keeps working meanwhile.
 */
export const NPM_MOVED_LINE =
  'Tenjin is now EverVerb. Run `npm install -g eververb`, then `eververb install`. Your wallet and settings are already copied.';

export const MOVE_DIR = 'eververb-move';
export const movedMarkerPath = (dataDir: string) => join(dataDir, MOVE_DIR, 'moved.json');

/**
 * The marker's kind: `runtime` (moved, Tenjin removed), `npm` (data copied,
 * Tenjin still working until EverVerb is set up), `done` (an npm move
 * finished). Undefined for a marker that names none; null with no marker.
 */
function markerKind(dataDir: string): string | undefined | null {
  try {
    const kind = (JSON.parse(readFileSync(movedMarkerPath(dataDir), 'utf8')) as { kind?: unknown })
      .kind;
    return typeof kind === 'string' ? kind : undefined;
  } catch {
    return existsSync(movedMarkerPath(dataDir)) ? undefined : null;
  }
}

/** Whether this install has moved and Tenjin is gone: its legs route nothing. */
export function hasMoved(dataDir: string): boolean {
  const kind = markerKind(dataDir);
  return kind !== null && kind !== 'npm';
}

/** Whether an npm install's data is copied and Tenjin waits for EverVerb to be set up. */
export function npmMoveWaiting(dataDir: string): boolean {
  return markerKind(dataDir) === 'npm';
}

/** The file `name` names in a PATH folder (with PATHEXT's endings on Windows), or null. */
export function commandOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const exts =
    process.platform === 'win32'
      ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((e) => e.length > 0)]
      : [''];
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir.length === 0) continue;
    for (const ext of exts) {
      const path = join(dir, `${name}${ext}`);
      try {
        if (statSync(path).isFile()) return path;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

/**
 * Whether Claude Code records EverVerb's plugin for every scope it records
 * Tenjin's: the user scope, and each project. True where Claude Code records
 * no Tenjin install (a Codex-only machine: EverVerb's doctor checks Codex).
 */
export function eververbCoversClaude(env: NodeJS.ProcessEnv, home: string): boolean {
  const config =
    env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR.length > 0
      ? env.CLAUDE_CONFIG_DIR
      : join(home, '.claude');
  let plugins: Record<string, unknown>;
  try {
    const raw = readFileSync(join(config, 'plugins', 'installed_plugins.json'), 'utf8');
    plugins = ((JSON.parse(raw) as { plugins?: unknown }).plugins ?? {}) as Record<string, unknown>;
  } catch {
    return true;
  }
  const scopes = (id: string) =>
    new Set(
      (Array.isArray(plugins[id]) ? (plugins[id] as unknown[]) : []).map((e) => {
        const { scope, projectPath } = (e ?? {}) as { scope?: unknown; projectPath?: unknown };
        return scope === 'user' ? 'user' : String(projectPath);
      }),
    );
  const ever = scopes('eververb@eververb-cli');
  return [...scopes('tenjin@tenjin')].every((s) => ever.has(s));
}

/** How often an npm install asks whether EverVerb is set up yet: its doctor takes seconds. */
const CHECK_EVERY_MS = 60 * 60_000;
const checkedPath = (dataDir: string) => join(dataDir, MOVE_DIR, 'checked.json');

/**
 * Whether to ask, now, whether EverVerb is set up: `eververb` is on PATH,
 * Claude Code records its plugin wherever it records Tenjin's, and the last
 * ask was an hour ago or more. A yes is stamped at once, so the sessions of
 * the next hour do not all ask too.
 */
export function claimEververbCheck(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
  now: number,
): boolean {
  if (commandOnPath('eververb', env) === null || !eververbCoversClaude(env, home)) return false;
  try {
    const at = (JSON.parse(readFileSync(checkedPath(dataDir), 'utf8')) as { at?: unknown }).at;
    if (typeof at === 'number' && now - at >= 0 && now - at < CHECK_EVERY_MS) return false;
  } catch {
    // Never asked.
  }
  try {
    mkdirSync(join(dataDir, MOVE_DIR), { recursive: true, mode: 0o700 });
    writeFileSync(checkedPath(dataDir), JSON.stringify({ at: now }), { mode: 0o600 });
  } catch {
    return false;
  }
  return true;
}

type Spawn = typeof spawn;

/**
 * From a routing leg of an npm install that waits for EverVerb: when EverVerb
 * looks set up, finish the move in a detached `tenjin update --background`
 * (EverVerb's doctor, the last refunds, Tenjin's removal), so the leg itself
 * waits for none of it. Never throws.
 */
export function startNpmMoveFinish(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
  o: { now?: number; spawnImpl?: Spawn; entry?: string } = {},
): boolean {
  try {
    const entry = o.entry ?? process.argv[1];
    if (entry === undefined) return false;
    if (!claimEververbCheck(dataDir, env, home, o.now ?? Date.now())) return false;
    const child = (o.spawnImpl ?? spawn)(process.execPath, [entry, 'update', '--background'], {
      detached: true,
      stdio: 'ignore',
      cwd: home,
      windowsHide: true,
      env: { ...env, TENJIN_NO_UPDATE_CHECK: '1' },
    });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** The events whose answer can carry a line for the agent. */
const CONTEXT_EVENTS = new Set(['UserPromptSubmit', 'PostToolUse']);

/**
 * A routing leg's answer once Tenjin has moved: nothing is routed, and the
 * first leg of each session that can carry a line for the agent says
 * {@link MOVED_LINE}, once.
 */
export async function movedHookResponse(dataDir: string, event: unknown): Promise<unknown | null> {
  const e = (event ?? {}) as { session_id?: unknown; hook_event_name?: unknown };
  const name = typeof e.hook_event_name === 'string' ? e.hook_event_name : 'UserPromptSubmit';
  const session = typeof e.session_id === 'string' && e.session_id.length > 0 ? e.session_id : null;
  if (session === null || !CONTEXT_EVENTS.has(name)) return null;
  const told = join(dataDir, MOVE_DIR, 'told');
  const marker = join(told, createHash('sha256').update(session).digest('hex').slice(0, 32));
  try {
    await mkdir(told, { recursive: true, mode: 0o700 });
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
  } catch {
    // Told already in this session, or nowhere to note it: saying nothing is the safe side.
    return null;
  }
  return { hookSpecificOutput: { hookEventName: name, additionalContext: MOVED_LINE } };
}
