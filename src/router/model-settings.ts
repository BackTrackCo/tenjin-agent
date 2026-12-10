import { realpath } from 'node:fs/promises';
import { sep } from 'node:path';
import {
  loadRawConfig,
  resolveSettings,
  type PartialConfig,
  type RouterContext,
} from '../lib/config';
import { routerSettings } from './settings';

/** What an offer runs under: where it may work, its cap and the router it was offered by. */
export type ModelSettings = {
  version: number;
  scope: 'repositories' | 'native-workspace';
  root: string;
  repositories: string[];
  maxJobAtomic: bigint;
  routerOrigin: string;
  context: RouterContext;
};

/**
 * A NEON JOB HAS NO TENJIN ROUTER AND NO CONSENT RECORD. The router never offers Neon, so a job
 * starts only when the person, or a skill the person runs, asks for it by calling the door.
 * Its settings and its transport carry this fixed marker where a DeepSeek job carries the
 * router's origin. The seller is never named here: a job's seller comes from the provider row
 * the door read, saved with the job.
 */
export const NEON_ROUTER_ORIGIN = 'tenjin:neon';
/** Which provider's consent and worker a job or a call belongs to. */
export type WorkerProvider = 'deepseek' | 'neon';
/** The provider a job runs on: Neon only when its decision says so, else DeepSeek. */
export function providerOf(job: { decision: Record<string, unknown> }): WorkerProvider {
  return job.decision.provider === 'neon' ? 'neon' : 'deepseek';
}

/** The person's per-call spend limit, the same one the tool router applies to one paid call. */
export function perCallLimitAtomic(config: PartialConfig): bigint {
  return BigInt(resolveSettings({ config, flags: {}, env: process.env }).maxAutoSpend.value);
}

/** A named directory covers its descendants, never its parent or a sibling prefix. */
export function disclosureCovers(repositories: readonly string[], path: string): boolean {
  return repositories.some(
    (root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`),
  );
}

/**
 * What a worker's job runs under.
 *
 * A NEON JOB needs no consent: the person or a skill they run asks for it, and only the
 * person's spend limits apply. `router.enabled false` stops the hooks' automatic suggestions, not a job
 * the agent starts itself, so it is not read here; settings that cannot be read stop the job. From the person's side a job is
 * one call, so its cap is their per-call spend limit, read fresh.
 *
 * NO SAVED SETTING TURNS A DEEPSEEK OFFER ON. `router.subagents`, `router.subagentConsent` and
 * `router.windowsWorker` may still sit in the config file of a person who turned the feature on
 * with an earlier build. This build never reads them, leaves the file as it is and charges
 * nothing for them. With no consent no Agent call is held and no offer is made; the code that
 * would act on one goes with the offer path. Legacy native-tier/effort settings grant nothing.
 */
export async function modelSettings(
  dataDir: string,
  cwd: string,
  provider: WorkerProvider = 'deepseek',
): Promise<ModelSettings | null> {
  if (provider !== 'neon') return null;
  const config = await loadRawConfig(dataDir);
  const settings = await routerSettings({ cwd, dataDir, config });
  const root = await realpath(cwd).catch(() => null);
  if (!root) return null;
  return {
    version: 1,
    scope: 'native-workspace',
    root,
    repositories: [root],
    maxJobAtomic: perCallLimitAtomic(config),
    routerOrigin: NEON_ROUTER_ORIGIN,
    context: settings.context.value,
  };
}
