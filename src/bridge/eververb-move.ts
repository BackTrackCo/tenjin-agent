import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { CommandContext } from '../context';
import { TLS_OFF } from '../lib/auto-update';
import { loadRawConfig } from '../lib/config';
import { LockTimeoutError, withRuntimeLock } from '../lib/lock';
import { emitNotice, sanitizeForTerminal } from '../lib/output';
import { runtimeDir } from '../lib/paths';
import { readRuntimeState } from '../lib/runtime-layout';
import { writePrivate } from '../router/store-files';
import type { Launch } from './eververb-install';
import { hasMoved, MOVE_DIR, MOVED_LINE, movedMarkerPath, sentence } from './eververb-moved';

/**
 * THE MOVE TO EVERVERB. Tenjin's last release moves each install to EverVerb
 * once, by itself: it installs `eververb` from npm, checked against EverVerb's
 * release provenance, and runs `eververb install`. That install does the swap:
 * EverVerb set up for every agent and project Tenjin had, the router's tool
 * names renamed, and Tenjin's plugin, launcher and runtime removed. EverVerb
 * keeps Tenjin's data folder, wallet, keychain entries and variables, so
 * nothing is copied, refunded or moved here.
 *
 * `eververb install` can remove the runtime this code runs from. Everything
 * the move needs is loaded before it starts; after it, this code only writes
 * its marker and prints.
 *
 * A move that fails records why for `tenjin doctor` and is tried again a day
 * later. One process at a time, under its own lock.
 *
 * Bridge code: "Rename the CLI to EverVerb" deletes `src/bridge` whole.
 */

export { MOVED_LINE, hasMoved };

/** Said before a move that a terminal command starts: the terminal waits for it. */
export const MOVING_LINE =
  "Moving Tenjin to EverVerb. This can take a few minutes; don't close the terminal.";

export type MoveTrigger = 'background' | 'interactive' | 'manual';
export type MoveOutcome = 'moved' | 'already' | 'blocked' | 'waiting' | 'failed' | 'busy' | 'off';
type MoveResult = { outcome: MoveOutcome; reason?: string };

const DAY_MS = 24 * 60 * 60_000;
/**
 * When another attempt may take over this move's lock from a holder whose pid
 * still runs. A holder that died is taken over at once, by its pid; age frees
 * only a lock whose pid was reused. So this sits far above the longest move:
 * EverVerb's download (2 minutes) and its install (15). The runtime lock's 10
 * minutes would let a second attempt start while the first still installs.
 */
const MOVE_LOCK_STALE_MS = 60 * 60_000;
/** Room for `eververb install`'s error message and its fix, whole. */
const REASON_LIMIT = 600;

const moveDir = (dataDir: string) => join(dataDir, MOVE_DIR);
const attemptPath = (dataDir: string) => join(moveDir(dataDir), 'attempt.json');
/** Where `eververb` is unpacked to run its install; removed after. */
const stageRoot = (dataDir: string) => join(moveDir(dataDir), 'stage');

/** The last attempt that did not move: why, for doctor and the day's wait. */
const attemptSchema = z.object({
  v: z.literal(1),
  attemptedAt: z.number(),
  outcome: z.enum(['failed', 'waiting']),
  reason: z.string(),
});
type Attempt = z.infer<typeof attemptSchema>;
const markerSchema = z.object({
  v: z.literal(1),
  movedAt: z.number(),
  version: z.string(),
  told: z.boolean().optional(),
});
type Marker = z.infer<typeof markerSchema>;

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const readAttempt = (dataDir: string) => readJson(attemptPath(dataDir), attemptSchema);
export const readMarker = (dataDir: string) => readJson(movedMarkerPath(dataDir), markerSchema);
const writeAttempt = (dataDir: string, a: Attempt) =>
  writePrivate(attemptPath(dataDir), JSON.stringify(a));
const writeMarker = (dataDir: string, m: Marker) =>
  writePrivate(movedMarkerPath(dataDir), JSON.stringify(m));

function reasonOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return sanitizeForTerminal(text).replace(/\s+/g, ' ').trim().slice(0, REASON_LIMIT);
}

/** Whether Tenjin is set up for an agent: Codex, or a plugin install Claude Code records. */
async function tenjinSetUp(dataDir: string, env: NodeJS.ProcessEnv, home: string) {
  const [{ recordedHosts }, { installRecords }] = await Promise.all([
    import('../router/hosts'),
    import('../router/uninstall'),
  ]);
  const hosts = await recordedHosts({}, dataDir);
  if (hosts.includes('codex')) return true;
  return hosts.includes('claude') && (await installRecords(dataDir, env, home)).length > 0;
}

/** `update.mode`, as the background update reads it. */
const updateModeOf = async (dataDir: string) =>
  (await loadRawConfig(dataDir).catch(() => null))?.update?.mode ?? 'auto';

/**
 * WHY THIS INSTALL CANNOT MOVE, said so a person can act on it, or null when
 * it can. Asked by every attempt and by `tenjin doctor`.
 */
export async function moveBlocker(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string | null> {
  if (readRuntimeState(runtimeDir(dataDir)) === null) {
    return 'Tenjin has no runtime here. Run `tenjin install`; the move follows.';
  }
  if (!(await tenjinSetUp(dataDir, env, home))) return 'Tenjin is not set up for any agent here.';
  return null;
}

/** The steps, each its own seam: tests replace them one at a time. */
export interface MoveSteps {
  latest(): Promise<string>;
  /** Background only: why `version` is too new to take today, or null. */
  tooNew(version: string): Promise<string | null>;
  /** `version` unpacked under `root`, only once its provenance check passes. */
  stage(root: string, version: string): Promise<Launch>;
  /** `eververb install`; resolves only once EverVerb is set up and Tenjin's plugin is gone. */
  install(launch: Launch): Promise<void>;
}

export interface MoveDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  steps?: Partial<MoveSteps>;
  /** Called once the move starts its download and install. */
  onStart?: () => void;
}

/** The real steps, loaded whole before the move starts: a command that does not move pays for none of it. */
async function realSteps(ctx: CommandContext, home: string): Promise<MoveSteps> {
  const [install, update] = await Promise.all([
    import('./eververb-install'),
    import('../commands/update'),
  ]);
  const timeoutMs = ctx.flags.timeout;
  return {
    latest: () => install.eververbLatest(timeoutMs),
    tooNew: (version) => update.tooNewForBackground(version, ctx, {}, 'eververb'),
    stage: (root, version) => install.stageEververb(root, version),
    install: (launch) => install.installEververb(launch, home),
  };
}

/**
 * Try the move once, as `trigger` asks and `update.mode` allows: only `auto`
 * moves by itself; `nudge` moves only for `tenjin update` run by hand; `off`
 * never moves. The background run waits a day after any attempt and takes
 * only a release a day old; an interactive command waits a day after a
 * failure; `tenjin update`, run by hand, waits for neither. Never throws.
 */
export async function runEververbMove(
  ctx: CommandContext,
  trigger: MoveTrigger,
  deps: MoveDeps = {},
): Promise<MoveResult> {
  try {
    const env = deps.env ?? process.env;
    const home = deps.homeDir ?? homedir();
    const now = deps.now ?? Date.now;
    if (env.CI !== undefined && env.CI.length > 0) return { outcome: 'blocked' };
    // The person's opt-out of updates, as the background update reads it. The
    // background run is past that check already: it was started with this set,
    // so its own children start nothing.
    if (trigger === 'interactive' && env.TENJIN_NO_UPDATE_CHECK === '1') {
      return { outcome: 'blocked' };
    }
    // Not by itself with TLS certificate checks off, as the background update
    // refuses too: anyone on the network path could then answer for the
    // registry, the attestations and the tarball alike.
    if (trigger === 'interactive' && env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      return { outcome: 'blocked', reason: TLS_OFF };
    }
    if (hasMoved(ctx.dataDir)) return { outcome: 'already' };
    const mode = await updateModeOf(ctx.dataDir);
    if (mode === 'off' || (mode === 'nudge' && trigger !== 'manual')) return { outcome: 'off' };
    const blocker = await moveBlocker(ctx.dataDir, env, home);
    if (blocker !== null) return { outcome: 'blocked', reason: blocker };
    const before = await readAttempt(ctx.dataDir);
    if (before !== null && trigger !== 'manual') {
      const recent = now() - before.attemptedAt < DAY_MS;
      if (recent && (trigger === 'background' || before.outcome === 'failed')) {
        return { outcome: 'waiting', reason: before.reason };
      }
    }
    return await withRuntimeLock(
      moveDir(ctx.dataDir),
      () => attemptMove(ctx, trigger, { home, now, steps: deps.steps, onStart: deps.onStart }),
      { lockWaitMs: 0, staleMs: MOVE_LOCK_STALE_MS },
    );
  } catch (err) {
    if (err instanceof LockTimeoutError) return { outcome: 'busy' };
    return { outcome: 'failed', reason: reasonOf(err) };
  }
}

async function attemptMove(
  ctx: CommandContext,
  trigger: MoveTrigger,
  o: {
    home: string;
    now: () => number;
    steps: Partial<MoveSteps> | undefined;
    onStart: (() => void) | undefined;
  },
): Promise<MoveResult> {
  const { dataDir } = ctx;
  if (hasMoved(dataDir)) return { outcome: 'already' };
  const steps: MoveSteps = { ...(await realSteps(ctx, o.home)), ...o.steps };
  const attemptedAt = o.now();
  const record = async (outcome: Attempt['outcome'], reason: string): Promise<MoveResult> => {
    await writeAttempt(dataDir, { v: 1, attemptedAt, outcome, reason });
    return { outcome, reason };
  };
  const root = stageRoot(dataDir);
  try {
    const version = await steps.latest();
    if (trigger === 'background') {
      const tooNew = await steps.tooNew(version);
      if (tooNew !== null) return await record('waiting', tooNew);
    }
    o.onStart?.();
    const launch = await steps.stage(root, version);
    await steps.install(launch);
    // EverVerb is set up and Tenjin's plugin is gone. The runtime this runs
    // from may be gone too: only code already loaded runs from here.
    await writeMarker(dataDir, { v: 1, movedAt: o.now(), version });
    await rm(attemptPath(dataDir), { force: true });
    return { outcome: 'moved' };
  } catch (err) {
    return await record('failed', reasonOf(err));
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

const didNotMove = (reason: string) =>
  `Tenjin did not move to EverVerb: ${sentence(reason)} \`tenjin doctor\` shows this until it moves.`;

/**
 * After a command at a terminal: try the move, saying first that it runs, and
 * say so once it has moved, or why a move that started failed.
 */
export async function moveAfterCommand(
  ctx: CommandContext,
  json: boolean,
  deps: MoveDeps = {},
): Promise<void> {
  try {
    let started = false;
    const result = await runEververbMove(ctx, 'interactive', {
      ...deps,
      onStart: () => {
        started = true;
        emitNotice(ctx.io, MOVING_LINE, { json });
      },
    });
    if (result.outcome === 'moved' || result.outcome === 'already') {
      await tellOnce(ctx, json);
    } else if (started && result.outcome === 'failed' && result.reason !== undefined) {
      emitNotice(ctx.io, didNotMove(result.reason), { json });
    }
  } catch {
    // The command's own result stands.
  }
}

/**
 * `tenjin update` run by hand, at a terminal or not: the move, and the line
 * its result carries. Only a terminal sees {@link MOVING_LINE} first.
 */
export async function moveByHand(
  ctx: CommandContext,
  deps: MoveDeps = {},
): Promise<{ moved: boolean; line?: string }> {
  const result = await runEververbMove(ctx, 'manual', {
    ...deps,
    onStart: () => emitNotice(ctx.io, MOVING_LINE, { json: ctx.flags.json }),
  });
  if (result.outcome === 'moved' || result.outcome === 'already') {
    return { moved: true, line: MOVED_LINE };
  }
  const failed = result.outcome === 'failed' || result.outcome === 'blocked';
  return failed && result.reason !== undefined
    ? { moved: false, line: didNotMove(result.reason) }
    : { moved: false };
}

/** {@link MOVED_LINE}, once, to a person at a terminal. */
async function tellOnce(ctx: CommandContext, json: boolean): Promise<void> {
  const marker = await readMarker(ctx.dataDir);
  if (marker === null || marker.told === true || json || !ctx.io.isTTY) return;
  emitNotice(ctx.io, MOVED_LINE, { json });
  await writeMarker(ctx.dataDir, { ...marker, told: true });
}

/** `tenjin doctor`'s line about the move, or null before there is anything to say. */
export async function moveDoctorLine(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | null> {
  if (hasMoved(dataDir)) return MOVED_LINE;
  const mode = await updateModeOf(dataDir);
  if (mode === 'off') {
    return 'EverVerb: Tenjin is now EverVerb, and updates are off here, so this install does not move. Turn them on with `tenjin config set update.mode auto`.';
  }
  const blocker = await moveBlocker(dataDir, env, home).catch(() => null);
  if (blocker !== null) return `EverVerb: this install does not move by itself. ${blocker}`;
  if (env.TENJIN_NO_UPDATE_CHECK === '1') {
    return 'EverVerb: Tenjin is now EverVerb, and TENJIN_NO_UPDATE_CHECK=1 keeps this install from moving by itself. Run `tenjin update` to move it.';
  }
  if (mode === 'nudge') {
    return 'EverVerb: Tenjin is now EverVerb, and `update.mode nudge` keeps this install from moving by itself. Run `tenjin update` to move it.';
  }
  const attempt = await readAttempt(dataDir);
  if (attempt === null) return null;
  const when = new Date(attempt.attemptedAt).toISOString().slice(0, 16).replace('T', ' ');
  return attempt.outcome === 'waiting'
    ? `EverVerb: the move waits (${attempt.reason}), checked ${when} UTC.`
    : `EverVerb: the move failed at ${when} UTC: ${sentence(attempt.reason)} Tenjin keeps working and tries again a day later.`;
}
