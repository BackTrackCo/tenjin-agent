import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PLUGIN_ID } from './names';
import { folderState, installedThroughCommands, type PluginScope } from './plugin-registration';

/**
 * Is EverVerb installed for Claude Code here? Read from disk, with no `claude`
 * binary asked. Install, uninstall, doctor and the host record each count
 * different signs of an install, so each caller names the ones it counts.
 */

/**
 * What shows an install of ours, read in this order and only when named. A
 * file that cannot be read shows nothing.
 *
 * - `record`: Claude Code's own `plugins/installed_plugins.json` lists
 *   `eververb@eververb-cli`, in any scope.
 * - `enabled`: the project's `.claude/settings.local.json` enables it (a
 *   project only).
 * - `folder`: the plugin folder of ours for the scope.
 */
export type InstallSign = 'record' | 'enabled' | 'folder';

/** Does any of `signs` show an install of ours at `scope` (for a project, the one in `cwd`)? */
export async function claudeInstallAt(
  scope: PluginScope,
  env: NodeJS.ProcessEnv,
  home: string,
  cwd: string,
  signs: readonly InstallSign[],
): Promise<boolean> {
  const counts = (sign: InstallSign): boolean => signs.includes(sign);
  if (counts('record') && (await installedThroughCommands(env, home))) return true;
  if (counts('enabled') && scope === 'local' && (await enabledIn(cwd))) return true;
  return counts('folder') && (await folderState(scope, env, home, cwd)).state === 'ours';
}

/** `eververb@eververb-cli` enabled in the project's own `.claude/settings.local.json`. */
async function enabledIn(dir: string): Promise<boolean> {
  const local = await readFile(join(dir, '.claude', 'settings.local.json'), 'utf8')
    .then((raw) => JSON.parse(raw) as { enabledPlugins?: Record<string, unknown> })
    .catch(() => null);
  return local?.enabledPlugins?.[PLUGIN_ID] === true;
}
