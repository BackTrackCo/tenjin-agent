import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * WHAT A TENJIN THAT HAS MOVED TO EVERVERB SAYS in a session that was open
 * when it moved: node built-ins only, since every routing leg asks it first.
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

/** What the person is told, once, and what the agent is told in a session open when it moved. */
export const MOVED_LINE = 'Tenjin is now EverVerb. Use `eververb`.';

export const MOVE_DIR = 'eververb-move';
export const movedMarkerPath = (dataDir: string) => join(dataDir, MOVE_DIR, 'moved.json');

/** Whether this install has moved: `eververb install` set EverVerb up and removed Tenjin's plugin. */
export function hasMoved(dataDir: string): boolean {
  return existsSync(movedMarkerPath(dataDir));
}

/**
 * The move a command run at a terminal tries after it: `tenjin update` by
 * hand is `manual`; any other command is `interactive`. `update --check`,
 * the background update (which tries it itself), and the commands that set
 * up, remove or check the install try none.
 */
export function moveTriggerFor(
  command: string,
  opts: { check?: unknown; background?: unknown },
): 'interactive' | 'manual' | null {
  if (opts.background === true || ['install', 'uninstall', 'doctor'].includes(command)) return null;
  if (command === 'update') return opts.check === true ? null : 'manual';
  return 'interactive';
}

/** `text` as a sentence, so the next one does not run into it. */
export const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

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
