import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { hasCode } from '../lib/errno';
import { ROUTING_FEE_PERCENT } from './fee';
import { PRIVATE } from './store-files';

/**
 * The first routing call after an upgrade tells the person the new fee terms
 * in the hook's `systemMessage` or the request tool's summary. The old
 * per-answer notice predates removal of the fixed cap. Limits stay unchanged.
 * Install records anyone who approved limits on the new terms as told.
 *
 * One file per terms id under `<dataDir>/router/terms`, made with an exclusive
 * create, so two legs at once tell it once between them.
 */

/** The terms this build states; new terms get a new id. */
const TERMS_ID = 'routing-spend-limits';

/** What the person is told once about the changed routing terms. */
export const TERMS_CHANGED_SENTENCE = `Routing fees are ${ROUTING_FEE_PERCENT}% of the estimated tool cost. Your spend limits still apply. EverVerb no longer sets a separate fee cap.`;

function marker(dataDir: string): string {
  return join(dataDir, 'router', 'terms', TERMS_ID);
}

/** Record the terms as told; true only for the caller that recorded them first. */
async function record(dataDir: string): Promise<boolean> {
  const path = marker(dataDir);
  await mkdir(join(dataDir, 'router', 'terms'), { recursive: true, mode: PRIVATE.dirMode });
  try {
    const file = await open(path, 'wx', PRIVATE.mode);
    await file.close();
    return true;
  } catch (err) {
    if (hasCode(err, 'EEXIST')) return false;
    throw err;
  }
}

/** The sentence for the first routing call that has not told it, else null.
 *  A store that cannot be written tells nothing. */
export async function termsNotice(dataDir: string): Promise<string | null> {
  return (await record(dataDir).catch(() => false)) ? TERMS_CHANGED_SENTENCE : null;
}

/** Install, once the person approved limits on these terms. Never throws. */
export async function recordTermsTold(dataDir: string): Promise<void> {
  await record(dataDir).catch(() => undefined);
}
