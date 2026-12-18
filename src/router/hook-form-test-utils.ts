import { posix, win32 } from 'node:path';
import { isRecord } from '../lib/guards';

/**
 * HOW CLAUDE CODE RUNS A COMMAND. With `args` (exec form) it spawns `command`
 * from PATH with no shell, and on Windows that needs a real executable, never
 * the `eververb` `.cmd` shim. Without `args` (shell form) it goes to `sh -c`, Git
 * Bash or PowerShell, where bash syntax fails. EverVerb writes exec form only,
 * and the plugin tests check every rendered launch against these.
 */

export type HookForm = 'exec' | 'shell';

/** The npm shim's names, which only a shell can start on Windows. */
const EVERVERB_SHIM = /(^|[\\/])eververb(\.cmd|\.bat|\.ps1)?$/i;
/** Characters a shell would read, which exec form passes through as written. */
const SHELL_SYNTAX = /[\s"'`$|&;<>()]/;
/**
 * The same for an absolute command, the runtime's own Node: a home folder may
 * hold spaces or parentheses (`C:\Users\Jane Doe`), which exec form passes as
 * one path and only a shell would split, so only what no such path needs is
 * refused.
 */
const ABSOLUTE_SHELL_SYNTAX = /["'`$|&;<>]/;

/** The form a `command` handler runs in, or null for any other handler type. */
export function commandForm(handler: unknown): HookForm | null {
  if (!isRecord(handler) || handler.type !== 'command') return null;
  return Array.isArray(handler.args) ? 'exec' : 'shell';
}

/** Why a command handler or stdio server entry needs a shell, or null when it needs none. */
export function shellDependence(launch: unknown): string | null {
  if (!isRecord(launch)) return 'not an object';
  const { command, args } = launch;
  if (typeof command !== 'string' || command.length === 0) return 'no command';
  if (!Array.isArray(args)) return `\`${command}\` has no args array, so a shell runs it`;
  if (args.some((a) => typeof a !== 'string')) return `\`${command}\` has a non-string argument`;
  const absolute = posix.isAbsolute(command) || win32.isAbsolute(command);
  if ((absolute ? ABSOLUTE_SHELL_SYNTAX : SHELL_SYNTAX).test(command)) {
    return `\`${command}\` holds shell syntax`;
  }
  if (EVERVERB_SHIM.test(command)) {
    return `\`${command}\` is the npm shim, which Windows cannot spawn without a shell`;
  }
  return null;
}
