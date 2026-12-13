import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * WHAT A TENJIN THAT HAS MOVED TO EVERVERB SAYS, in a session that was open
 * when it moved: node built-ins only, since every routing leg asks it first.
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

/** What the person is told, once, and what the agent is told in a session open when it moved. */
export const MOVED_LINE = 'Tenjin is now EverVerb. Use `eververb`.';

/**
 * The same, for an install with no runtime of its own (npm's global install):
 * its data moved, and EverVerb is the person's to install, the same way.
 */
export const NPM_MOVED_LINE =
  'Tenjin is now EverVerb. Run `npm install -g eververb`; your wallet and settings are already moved.';

export const MOVE_DIR = 'eververb-move';
export const movedMarkerPath = (dataDir: string) => join(dataDir, MOVE_DIR, 'moved.json');

/** The line for this install: {@link NPM_MOVED_LINE} where only its data moved. */
export function movedLine(dataDir: string): string {
  try {
    const marker = JSON.parse(readFileSync(movedMarkerPath(dataDir), 'utf8')) as { kind?: unknown };
    return marker.kind === 'npm' ? NPM_MOVED_LINE : MOVED_LINE;
  } catch {
    return MOVED_LINE;
  }
}

/** Whether this install has moved. */
export function hasMoved(dataDir: string): boolean {
  return existsSync(movedMarkerPath(dataDir));
}

/** The events whose answer can carry a line for the agent. */
const CONTEXT_EVENTS = new Set(['UserPromptSubmit', 'PostToolUse']);

/**
 * A routing leg's answer once Tenjin has moved: nothing is routed, and the
 * first leg of each session that can carry a line for the agent says
 * {@link movedLine}, once.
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
  return { hookSpecificOutput: { hookEventName: name, additionalContext: movedLine(dataDir) } };
}
