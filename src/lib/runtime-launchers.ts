import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, posix, win32 } from 'node:path';
import {
  LAUNCHER_MARKER,
  renderLauncherCmd,
  renderLauncherSh,
  type RuntimeLaunch,
} from '../router/plugin-files';
import { writeFileAtomic } from './atomic-json';
import { LAUNCHER_COMMANDS, launcherDir, type LauncherCommand } from './paths';
import { packageRootOf } from './runtime-place';

// ---------------------------------------------------------------------------
// Launchers
// ---------------------------------------------------------------------------

/**
 * `written` or `current` (ours, now right), `foreign` (a file that is not
 * ours, left as it is), `npm` (npm's own link with prefix `~/.local`, left),
 * `failed` (not written), `skipped` (no launcher for this run).
 */
export type LauncherState = 'written' | 'current' | 'foreign' | 'npm' | 'failed' | 'skipped';

/** One command's launcher files and what happened to them. */
export interface CommandLauncher {
  paths: string[];
  state: LauncherState;
  reason?: string;
}

/** The `tenjin` launcher's result, with the folder's PATH facts and the `eververb` launcher's own result. */
export interface LauncherResult extends CommandLauncher {
  /** Is the launcher folder on this environment's PATH? */
  onPath: boolean;
  /** The line that puts it there, when it is not. */
  pathLine?: string;
  eververb: CommandLauncher;
}

/** One command's launcher files: the sh launcher, and the `.cmd` beside it on win32. */
const commandFiles = (command: LauncherCommand, platform: NodeJS.Platform): string[] =>
  platform === 'win32' ? [command, `${command}.cmd`] : [command];

/** Every launcher file name, command by command. */
export const launcherNames = (platform: NodeJS.Platform): string[] =>
  LAUNCHER_COMMANDS.flatMap((command) => commandFiles(command, platform));

/** The line that adds `~/.local/bin` to PATH for the shell this environment runs. Install prints it; it never edits a shell file. */
export function pathLine(env: NodeJS.ProcessEnv, _home: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `[Environment]::SetEnvironmentVariable('Path', "$env:USERPROFILE\\.local\\bin;" + [Environment]::GetEnvironmentVariable('Path','User'), 'User')`;
  }
  const add = `echo 'export PATH="$HOME/.local/bin:$PATH"' >>`;
  const shell = basename(env.SHELL ?? '');
  if (shell === 'zsh') return `${add} ~/.zshrc`;
  if (shell === 'bash') return `${add} ${platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc'}`;
  if (shell === 'fish') return 'fish_add_path ~/.local/bin';
  return 'export PATH="$HOME/.local/bin:$PATH"';
}

function onPath(dir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const p = platform === 'win32' ? win32 : posix;
  const raw = (platform === 'win32' ? (env.Path ?? env.PATH) : env.PATH) ?? '';
  const norm = (value: string) => {
    const full = p.resolve(value).replace(/[\\/]+$/, '');
    return platform === 'win32' ? full.toLowerCase() : full;
  };
  const want = norm(dir);
  return raw
    .split(p.delimiter)
    .filter((entry) => entry.length > 0)
    .some((entry) => norm(entry) === want);
}

/** npm's own launcher file (npm prefix `~/.local`): a link into a tenjin-cli package, or its shim naming one. */
async function npmsOwn(path: string, isLink: boolean, body: string | null): Promise<boolean> {
  if (isLink) {
    try {
      return packageRootOf(dirname(await realpath(path))) !== null;
    } catch {
      return false;
    }
  }
  return body !== null && /node_modules[\\/]tenjin-cli[\\/]/.test(body);
}

type LauncherFile = { state: 'absent' | 'ours' | 'npm' | 'foreign'; body: string | null };

export async function inspectLauncher(path: string): Promise<LauncherFile> {
  let link;
  try {
    link = await lstat(path);
  } catch {
    return { state: 'absent', body: null };
  }
  const body = await readFile(path, 'utf8').catch(() => null);
  if (await npmsOwn(path, link.isSymbolicLink(), body)) return { state: 'npm', body };
  if (!link.isSymbolicLink() && body !== null && body.includes(LAUNCHER_MARKER)) {
    return { state: 'ours', body };
  }
  return { state: 'foreign', body };
}

/**
 * One command's launcher files: left as they are when any is not ours (another
 * program's, or npm's own link), else each that differs is written atomically
 * at 0o755. Never throws; a failed write is `failed`.
 */
async function writeCommand(paths: string[], bodies: string[]): Promise<CommandLauncher> {
  const existing = await Promise.all(paths.map(inspectLauncher));
  const foreign = paths.filter((_, i) => existing[i]!.state === 'foreign');
  if (foreign.length > 0) {
    return { paths, state: 'foreign', reason: `${foreign.join(', ')} is not Tenjin's` };
  }
  if (existing.some((f) => f.state === 'npm')) return { paths, state: 'npm' };
  if (existing.every((f, i) => f.body === bodies[i])) return { paths, state: 'current' };
  try {
    for (const [i, path] of paths.entries()) {
      if (existing[i]!.body !== bodies[i]) {
        await writeFileAtomic(path, bodies[i]!, { mode: 0o755, dirMode: 0o755 });
      }
    }
  } catch (err) {
    return { paths, state: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }
  return { paths, state: 'written' };
}

/**
 * The launchers in `~/.local/bin`: `tenjin` and `eververb` (each with a `.cmd`
 * on Windows), every one the same runtime launcher, so a terminal finds Tenjin
 * with no npm folder and no `node` on PATH. Each command is decided on its own:
 * npm's `tenjin` or another program's never stops `eververb` being written, and
 * only a file carrying {@link LAUNCHER_MARKER} is replaced. Never throws; a
 * failed write is `failed`, and the runtime works without it.
 */
export async function writeLaunchers(
  home: string,
  launch: RuntimeLaunch,
  o: { env: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): Promise<LauncherResult> {
  const platform = o.platform ?? launch.platform ?? process.platform;
  const dir = launcherDir(home);
  const pathsOf = (command: LauncherCommand) =>
    commandFiles(command, platform).map((name) => join(dir, name));
  const found = onPath(dir, o.env, platform);
  const where = { onPath: found, ...(found ? {} : { pathLine: pathLine(o.env, home, platform) }) };
  let bodies: string[];
  try {
    const full = { ...launch, platform, home: launch.home ?? home };
    bodies = [renderLauncherSh(full), ...(platform === 'win32' ? [renderLauncherCmd(full)] : [])];
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      paths: pathsOf('tenjin'),
      state: 'failed',
      ...where,
      reason,
      eververb: { paths: pathsOf('eververb'), state: 'failed', reason },
    };
  }
  const tenjin = await writeCommand(pathsOf('tenjin'), bodies);
  const eververb = await writeCommand(pathsOf('eververb'), bodies);
  return { ...tenjin, ...where, eververb };
}

/** Remove the launchers this CLI wrote; anything without the marker is left and named. */
export async function removeLaunchers(
  home: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ removed: string[]; left: string[] }> {
  const removed: string[] = [];
  const left: string[] = [];
  // Every command's `.cmd` too, whatever the platform: a stray one of ours goes.
  for (const name of launcherNames('win32')) {
    const path = join(launcherDir(home), name);
    const found = await inspectLauncher(path);
    if (found.state === 'absent') continue;
    if (found.state !== 'ours') {
      if (!name.endsWith('.cmd') || platform === 'win32') left.push(path);
      continue;
    }
    try {
      await rm(path, { force: true });
      removed.push(path);
    } catch {
      left.push(path);
    }
  }
  return { removed, left };
}
