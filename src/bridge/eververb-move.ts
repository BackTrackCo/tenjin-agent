import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { CommandContext } from '../context';
import { loadRawConfig } from '../lib/config';
import { LockTimeoutError, withRuntimeLock } from '../lib/lock';
import { emitNotice, sanitizeForTerminal } from '../lib/output';
import { formatUsdDisplay } from '../lib/money';
import { isDefaultDataDir, runtimeDir, tilde } from '../lib/paths';
import { PRODUCTION_ORIGIN } from '../lib/production-origin';
import { readRuntimeState } from '../lib/runtime-layout';
import { writePrivate } from '../router/store-files';
import type { CreatedSecret, ProjectCreated } from './eververb-copy';
import type { Launch, Scopes } from './eververb-install';
import {
  claimEververbCheck,
  hasMoved,
  MOVE_DIR,
  MOVED_LINE,
  movedMarkerPath,
  NPM_MOVED_LINE,
  npmMoveWaiting,
} from './eververb-moved';
import type { RewrittenFile } from './eververb-remove';

/**
 * THE MOVE TO EVERVERB. Tenjin's last release moves each install to EverVerb
 * once, by itself, and then never again:
 *
 *   refund every deposit EverVerb could not spend → copy `~/.tenjin` to
 *   `~/.eververb` and each project's router files, with what names Tenjin
 *   rewritten → copy the keychain entries → install EverVerb's runtime, checked
 *   against its release provenance → run EverVerb's own install for every host
 *   and scope Tenjin had → EverVerb's doctor passes → remove Tenjin (its
 *   runtime and data stay, as the backup) and rename the router's tool names
 *   the person wrote → refund again, for a deposit a session made meanwhile →
 *   mark it moved.
 *
 * An install with no runtime of its own (npm's global install) cannot be
 * replaced from here. Its deposits are refunded and its data, project
 * settings and keychain entries copied the same way, Tenjin keeps working, and
 * the person is told to install EverVerb the way they installed Tenjin
 * ({@link NPM_MOVED_LINE}). Once a later Tenjin run finds EverVerb set up (on
 * PATH, its plugin where Tenjin's is, its doctor passing), it refunds again,
 * removes Tenjin and renames the tool names, as the move does
 * ({@link finishNpmMove}).
 *
 * Any failure undoes what that attempt made, newest first, leaves Tenjin as it
 * was, records why for `tenjin doctor`, and waits a day. Everything an attempt
 * makes is in its journal before it is made, so an attempt that was killed is
 * undone by the next one. One process at a time, under its own lock.
 *
 * Bridge code: "Rename the CLI to EverVerb" deletes `src/bridge` whole.
 */

export { MOVED_LINE, NPM_MOVED_LINE, hasMoved };

export type MoveTrigger = 'background' | 'interactive' | 'manual';
export type MoveOutcome = 'moved' | 'already' | 'blocked' | 'waiting' | 'failed' | 'busy' | 'off';

const DAY_MS = 24 * 60 * 60_000;
/**
 * When another attempt may take over this move's lock from a holder whose pid
 * still runs. A holder that died is taken over at once, by its pid; age frees
 * only a lock whose pid was reused. So this sits far above the longest move:
 * refunds (each capped at a minute), EverVerb's runtime and Node (7 minutes),
 * an install and a doctor run per host and project (3 minutes each), the
 * second refund pass, and as long again to undo it all. The runtime lock's
 * 10 minutes would let a second attempt start while the first still installs.
 */
const MOVE_LOCK_STALE_MS = 6 * 60 * 60_000;
const REASON_LIMIT = 300;

const moveDir = (dataDir: string) => join(dataDir, MOVE_DIR);
const journalPath = (dataDir: string) => join(moveDir(dataDir), 'journal.json');
const markerPath = movedMarkerPath;

const scopesSchema = z.object({
  claudeUser: z.boolean(),
  projects: z.array(z.string()),
  codex: z.boolean(),
});
const launchSchema = z.object({ node: z.string(), entry: z.string(), version: z.string() });
const createdSchema = z.object({
  dir: z.boolean().optional(),
  projects: z
    .array(
      z.object({
        file: z.string().optional(),
        dir: z.string().optional(),
        gitignore: z.object({ path: z.string(), added: z.string() }).optional(),
      }),
    )
    .optional(),
  secrets: z
    .array(
      z.object({
        slot: z.enum(['wallet', 'vault']),
        account: z.string(),
        store: z.enum(['keychain', 'secret-service']),
      }),
    )
    .optional(),
  eververb: z.object({ scopes: scopesSchema, launch: launchSchema.optional() }).optional(),
  tenjinRemoved: z.object({ scopes: scopesSchema, wallet: z.boolean() }).optional(),
  tools: z
    .array(z.object({ path: z.string(), backup: z.string(), written: z.string() }))
    .optional(),
});
type Created = z.infer<typeof createdSchema>;
const journalSchema = z.object({
  v: z.literal(1),
  attemptedAt: z.number(),
  outcome: z.enum(['running', 'failed', 'waiting']),
  reason: z.string().optional(),
  created: createdSchema,
});
export type MoveJournal = z.infer<typeof journalSchema>;
const markerSchema = z.object({
  v: z.literal(1),
  movedAt: z.number(),
  version: z.string(),
  told: z.boolean().optional(),
  /**
   * `runtime`: moved, Tenjin removed. `npm`: the data copied, Tenjin working
   * until EverVerb is set up. `done`: that npm move finished.
   */
  kind: z.enum(['runtime', 'npm', 'done']).optional(),
  /** Why the last refund pass did not finish; the move stands. */
  refundsLeft: z.string().optional(),
  /** What that refund holds, when it was known (USDC base units). */
  refundsLeftAtomic: z.string().optional(),
  /** Why finishing an npm move failed last; the next Tenjin run tries again. */
  finishFailed: z.string().optional(),
  /**
   * Where Tenjin was set up when finishing an npm move began, kept before
   * anything is removed: a retry after the removal finds no record of it.
   */
  scopes: scopesSchema.optional(),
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

export const readJournal = (dataDir: string) => readJson(journalPath(dataDir), journalSchema);
export const readMarker = (dataDir: string) => readJson(markerPath(dataDir), markerSchema);
const writeJournal = (dataDir: string, j: MoveJournal) =>
  writePrivate(journalPath(dataDir), JSON.stringify(j));
const writeMarker = (dataDir: string, m: Marker) =>
  writePrivate(markerPath(dataDir), JSON.stringify(m));

const isProductionOrigin = (value: string | undefined) =>
  value !== undefined && URL.canParse(value) && new URL(value).origin === PRODUCTION_ORIGIN;

/** The variables EverVerb reads under its own name, and Tenjin's that it would not. */
const ENV_TWINS = [
  ['TENJIN_WALLET_PASSPHRASE', 'EVERVERB_WALLET_PASSPHRASE'],
  ['TENJIN_WALLET_KEY', 'EVERVERB_WALLET_KEY'],
  ['TENJIN_BASE_URL', 'EVERVERB_BASE_URL'],
] as const;

/**
 * Where EverVerb's data goes: EVERVERB_DATA_DIR, else `~/.eververb` for
 * Tenjin's default folder. Null for a folder of Tenjin's own with nothing
 * named for EverVerb: no guess is safe there.
 */
export function eververbTarget(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
): string | null {
  const named = env.EVERVERB_DATA_DIR;
  if (named !== undefined && named.length > 0) return resolve(named);
  return isDefaultDataDir(dataDir, home) ? join(home, '.eververb') : null;
}

/**
 * WHY THIS INSTALL DOES NOT MOVE, said so a person can act on it, or null
 * when it may. Asked by every attempt and by `tenjin doctor`. Only a setup
 * whose move is unambiguous moves: a known folder for EverVerb's data, and
 * every setting EverVerb reads under another name set for it too. No line
 * here ever sends anyone to a command that makes a new wallet.
 */
export async function moveBlocker(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<{ off: true } | { reason: string } | null> {
  const mode = (await loadRawConfig(dataDir).catch(() => null))?.update?.mode ?? 'auto';
  if (mode === 'off') return { off: true };
  const target = eververbTarget(dataDir, env, home);
  if (target === null) {
    return {
      reason: `TENJIN_DATA_DIR names a data folder of its own (${tilde(dataDir, home)}), so Tenjin cannot tell where EverVerb's goes. Set EVERVERB_DATA_DIR to the folder EverVerb should use, then run \`tenjin update\`.`,
    };
  }
  if (target === resolve(dataDir)) {
    return {
      reason: `EVERVERB_DATA_DIR names Tenjin's own data folder. Set it to a folder for EverVerb alone, then run \`tenjin update\`.`,
    };
  }
  for (const [tenjin, eververb] of ENV_TWINS) {
    const value = env[tenjin];
    // Tenjin's own router address is EverVerb's default: nothing to carry over.
    if (tenjin === 'TENJIN_BASE_URL' && isProductionOrigin(value)) continue;
    if (value !== undefined && value.length > 0 && env[eververb] !== value) {
      return {
        reason: `${tenjin} is set and EverVerb reads ${eververb} instead. Set ${eververb} to the same value, then run \`tenjin update\`.`,
      };
    }
  }
  const journal = await readJournal(dataDir);
  if (existsSync(target) && journal?.created.dir !== true) {
    return {
      reason: `EverVerb is already set up in ${tilde(target, home)}. Remove Tenjin with \`tenjin uninstall --all\`.`,
    };
  }
  return null;
}

/** The steps, each its own seam: tests and the end-to-end harness replace them one at a time. */
export interface MoveSteps {
  scopes(): Promise<Scopes>;
  latest(): Promise<string>;
  /** Background only: why `version` is too new to take today, or null. */
  tooNew(version: string): Promise<string | null>;
  /** The release's provenance, checked before any refund: nothing moves toward a release that fails it. */
  preflight(version: string): Promise<void>;
  refund(): Promise<void>;
  copyData(from: string, to: string): Promise<void>;
  copyProjects(projects: string[], onCreated: (c: ProjectCreated) => Promise<void>): Promise<void>;
  copySecrets(
    from: string,
    to: string,
    onCreated: (s: CreatedSecret) => Promise<void>,
  ): Promise<void>;
  stage(root: string, tenjinRoot: string, version: string): Promise<Launch>;
  install(launch: Launch, scopes: Scopes, wallet: boolean): Promise<void>;
  doctor(launch: Launch, scopes: Scopes): Promise<void>;
  removeTenjin(): Promise<void>;
  renameTools(
    projects: string[],
    backups: string,
    onWritten: (f: RewrittenFile) => Promise<void>,
  ): Promise<void>;
  removeRetiredSkills(projects: string[]): Promise<void>;
  /** After an npm move: null once the person has set EverVerb up for `scopes`, else why not. */
  eververbReady(scopes: Scopes): Promise<string | null>;
  // Undo
  uninstallEververb(launch: Launch, scopes: Scopes): Promise<string[]>;
  removeEververbLaunchers(): Promise<void>;
  removeSecrets(created: CreatedSecret[], to: string): Promise<void>;
  removeProjectCopies(created: ProjectCreated[]): Promise<void>;
  restoreTools(files: RewrittenFile[]): Promise<string[]>;
  restoreTenjin(scopes: Scopes, wallet: boolean): Promise<string[]>;
}

export interface MoveDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  steps?: Partial<MoveSteps>;
}

/** The real steps, loaded only when a move runs: a command that does not move pays for none of it. */
async function realSteps(
  ctx: CommandContext,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<MoveSteps> {
  const [copy, install, remove, deposits, update, provenance, skills] = await Promise.all([
    import('./eververb-copy'),
    import('./eververb-install'),
    import('./eververb-remove'),
    import('./eververb-deposits'),
    import('../commands/update'),
    import('../lib/runtime-provenance'),
    import('../lib/skill-placement'),
  ]);
  const timeoutMs = ctx.flags.timeout;
  const tenjinLaunch = () => {
    const launch = install.tenjinLaunch(ctx.dataDir);
    if (launch === null)
      throw new Error("Tenjin's runtime is gone, so Tenjin could not be set up again");
    return launch;
  };
  return {
    scopes: () => install.tenjinScopes(ctx, env, home),
    latest: () => install.eververbLatest({}, timeoutMs),
    tooNew: (version) => update.tooNewForBackground(version, ctx, {}, 'eververb'),
    preflight: async (version) => {
      await provenance.checkReleaseProvenance(version, {
        timeoutMs,
        release: install.EVERVERB_RELEASE,
      });
    },
    refund: () => deposits.refundDeposits(ctx),
    copyData: (from, to) => copy.copyData(from, to),
    copyProjects: (projects, onCreated) => copy.copyProjectConfigs(projects, onCreated),
    copySecrets: (from, to, onCreated) => copy.copySecrets(from, to, { env, onCreated }),
    stage: (root, tenjinRoot, version) => install.stageEververb(root, tenjinRoot, version, {}),
    install: (launch, scopes, wallet) => install.installEververb(launch, scopes, home, wallet, {}),
    doctor: (launch, scopes) => install.doctorEververb(launch, scopes, home, {}),
    removeTenjin: () => remove.removeTenjin(ctx, home, env),
    renameTools: (projects, backups, onWritten) =>
      remove.renameToolNames(home, projects, env, backups, onWritten),
    removeRetiredSkills: async (projects) => {
      await skills.removeRetiredSkills(home);
      for (const project of projects) await skills.removeRetiredSkills(home, project);
    },
    uninstallEververb: (launch, scopes) => install.uninstallEververb(launch, scopes, home, {}),
    eververbReady: (scopes) => install.eververbReady(scopes, home, env, {}),
    removeEververbLaunchers: () =>
      install.removeEververbLaunchers(home, eververbTarget(ctx.dataDir, env, home) ?? undefined),
    removeSecrets: (created, to) => copy.removeSecrets(created, to, { env }),
    removeProjectCopies: (created) => copy.removeProjectCopies(created),
    restoreTools: (files) => remove.restoreToolNames(files),
    restoreTenjin: (scopes, wallet) =>
      install.restoreTenjin(tenjinLaunch(), scopes, home, wallet, {}),
  };
}

function reasonOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return sanitizeForTerminal(text).replace(/\s+/g, ' ').trim().slice(0, REASON_LIMIT);
}

/**
 * UNDO, newest first: Tenjin set up again where it was removed, the renamed
 * files put back, EverVerb uninstalled, its keychain entries and its copy of
 * the data removed. What could not be undone is returned, and kept in the
 * journal for the next attempt to undo again; doctor says what is left.
 *
 * Where Tenjin could not be set up again, EverVerb stays as it is, with its
 * data and keychain entries: one of the two always works.
 */
async function undo(created: Created, everDir: string, steps: MoveSteps): Promise<Undone> {
  const left: string[] = [];
  const kept: Created = {};
  const attempt = async (what: string, fn: () => Promise<string[] | void>): Promise<boolean> => {
    try {
      const problems = await fn();
      if (Array.isArray(problems) && problems.length > 0) {
        left.push(`${what}: ${problems.join('; ')}`);
        return false;
      }
      return true;
    } catch (err) {
      left.push(`${what}: ${reasonOf(err)}`);
      return false;
    }
  };
  if (created.tools?.length) {
    if (!(await attempt('renamed tool names', () => steps.restoreTools(created.tools!)))) {
      kept.tools = created.tools;
    }
  }
  if (created.tenjinRemoved) {
    const { scopes, wallet } = created.tenjinRemoved;
    if (!(await attempt('setting Tenjin up again', () => steps.restoreTenjin(scopes, wallet)))) {
      return { left, kept: { ...created, ...kept } };
    }
  }
  if (created.eververb?.launch) {
    const { launch, scopes } = created.eververb;
    if (!(await attempt('removing EverVerb', () => steps.uninstallEververb(launch, scopes)))) {
      kept.eververb = created.eververb;
    }
  }
  if (created.eververb && kept.eververb === undefined) {
    if (!(await attempt("EverVerb's launcher", () => steps.removeEververbLaunchers()))) {
      kept.eververb = created.eververb;
    }
  }
  if (created.secrets?.length) {
    if (
      !(await attempt("EverVerb's keychain entries", () =>
        steps.removeSecrets(created.secrets!, everDir),
      ))
    ) {
      kept.secrets = created.secrets;
    }
  }
  if (created.projects?.length) {
    if (
      !(await attempt("the projects' EverVerb files", () =>
        steps.removeProjectCopies(created.projects!),
      ))
    ) {
      kept.projects = created.projects;
    }
  }
  if (created.dir) {
    if (!(await attempt(everDir, () => rm(everDir, { recursive: true, force: true })))) {
      kept.dir = true;
    }
  }
  return { left, kept };
}

interface Undone {
  left: string[];
  kept: Created;
}

const madeAnything = (c: Created) =>
  c.dir === true ||
  (c.projects?.length ?? 0) > 0 ||
  (c.secrets?.length ?? 0) > 0 ||
  c.eververb !== undefined ||
  c.tenjinRemoved !== undefined ||
  (c.tools?.length ?? 0) > 0;

/**
 * Try the move once, as `trigger` asks: the background run waits a day after
 * any attempt and takes only a release a day old; an interactive command
 * waits a day after a failure; `tenjin update`, run by hand, waits for
 * neither. Never throws.
 */
export async function runEververbMove(
  ctx: CommandContext,
  trigger: MoveTrigger,
  deps: MoveDeps = {},
): Promise<{ outcome: MoveOutcome; reason?: string }> {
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
    if (hasMoved(ctx.dataDir)) return { outcome: 'already' };
    if (npmMoveWaiting(ctx.dataDir)) {
      // A command asks at most hourly, and only once EverVerb looks set up;
      // `tenjin update` by hand, and the child a routing leg starts (which
      // claimed the check already), ask now.
      if (trigger === 'interactive' && !claimEververbCheck(ctx.dataDir, env, home, now())) {
        return { outcome: 'waiting' };
      }
      return await withRuntimeLock(
        moveDir(ctx.dataDir),
        () => finishNpmMove(ctx, { env, home, now, steps: deps.steps }),
        { lockWaitMs: 0, staleMs: MOVE_LOCK_STALE_MS },
      );
    }
    const blocker = await moveBlocker(ctx.dataDir, env, home);
    if (blocker !== null) {
      return 'off' in blocker ? { outcome: 'off' } : { outcome: 'blocked', reason: blocker.reason };
    }
    const before = await readJournal(ctx.dataDir);
    if (before !== null && before.outcome !== 'running' && trigger !== 'manual') {
      const recent = now() - before.attemptedAt < DAY_MS;
      if (recent && (trigger === 'background' || before.outcome === 'failed')) {
        return { outcome: 'waiting', ...(before.reason ? { reason: before.reason } : {}) };
      }
    }
    return await withRuntimeLock(
      moveDir(ctx.dataDir),
      () => attemptMove(ctx, trigger, { env, home, now, steps: deps.steps }),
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
    env: NodeJS.ProcessEnv;
    home: string;
    now: () => number;
    steps: Partial<MoveSteps> | undefined;
  },
): Promise<{ outcome: MoveOutcome; reason?: string }> {
  const { dataDir } = ctx;
  if (hasMoved(dataDir)) return { outcome: 'already' };
  const steps: MoveSteps = { ...(await realSteps(ctx, o.env, o.home)), ...o.steps };
  // Asked by the blocker check just before: never null here.
  const everDir = eververbTarget(dataDir, o.env, o.home)!;
  // No runtime of its own: npm's global install, which only npm replaces.
  const npm = readRuntimeState(runtimeDir(dataDir)) === null;
  const attemptedAt = o.now();
  const failed = async (reason: string, created: Created = {}) => {
    await writeJournal(dataDir, { v: 1, attemptedAt, outcome: 'failed', reason, created });
    return { outcome: 'failed' as const, reason };
  };

  // What an earlier attempt made and did not take back (it was killed, or its
  // undo failed) is undone before anything else.
  const left = await readJournal(dataDir);
  if (left !== null && madeAnything(left.created)) {
    const { left: problems, kept } = await undo(left.created, everDir, steps);
    if (problems.length > 0) {
      return failed(reasonOf(`an earlier attempt is not undone: ${problems.join('; ')}`), kept);
    }
    await writeJournal(dataDir, { ...left, outcome: 'failed', created: {} });
  }

  let scopes: Scopes;
  let version: string;
  try {
    scopes = await steps.scopes();
    if (scopes.projects.length === 0 && !scopes.claudeUser && !scopes.codex) {
      return { outcome: 'blocked', reason: 'Tenjin is not set up for any agent here' };
    }
    if (npm) return await moveData(ctx, steps, everDir, scopes, attemptedAt, o.now);
    version = await steps.latest();
    if (trigger === 'background') {
      const tooNew = await steps.tooNew(version);
      if (tooNew !== null) {
        await writeJournal(dataDir, {
          v: 1,
          attemptedAt,
          outcome: 'waiting',
          reason: tooNew,
          created: {},
        });
        return { outcome: 'waiting', reason: tooNew };
      }
    }
    await steps.preflight(version);
  } catch (err) {
    return failed(reasonOf(err));
  }

  const journal: MoveJournal = { v: 1, attemptedAt, outcome: 'running', created: {} };
  const save = () => writeJournal(dataDir, journal);
  const created = journal.created;
  await save();
  const wallet = existsSync(join(dataDir, 'wallet.json'));
  try {
    await steps.refund();
    // Made here, so a folder that appeared since the check is never counted as this move's.
    await mkdir(everDir, { mode: 0o700 });
    created.dir = true;
    await save();
    await steps.copyData(dataDir, everDir);
    created.projects = [];
    await steps.copyProjects(scopes.projects, async (c) => {
      created.projects!.push(c);
      await save();
    });
    created.secrets = [];
    await steps.copySecrets(dataDir, everDir, async (s) => {
      created.secrets!.push(s);
      await save();
    });
    const launch = await steps.stage(join(everDir, 'runtime'), runtimeDir(dataDir), version);
    created.eververb = { scopes, launch };
    await save();
    await steps.install(launch, scopes, wallet);
    await steps.doctor(launch, scopes);
    created.tenjinRemoved = { scopes, wallet };
    await save();
    await steps.removeTenjin();
    created.tools = [];
    await steps.renameTools(scopes.projects, join(moveDir(dataDir), 'backups'), async (f) => {
      created.tools!.push(f);
      await save();
    });
    const left = await refundAgain(steps);
    // Nothing above fails any more: the marker goes down, and with it the move is done.
    await writeMarker(dataDir, { v: 1, movedAt: o.now(), version, kind: 'runtime', ...left });
    await rm(journalPath(dataDir), { force: true });
    // Skills only Tenjin knew: removed where they are its own, and never a reason to undo.
    await steps.removeRetiredSkills(scopes.projects).catch(() => undefined);
    return { outcome: 'moved' };
  } catch (err) {
    const { left: problems, kept } = await undo(created, everDir, steps);
    return failed(
      reasonOf(
        problems.length === 0
          ? reasonOf(err)
          : `${reasonOf(err)}. Not undone: ${problems.join('; ')}`,
      ),
      // What could not be undone stays on record, for the next attempt to undo again.
      kept,
    );
  }
}

/**
 * THE LAST REFUND PASS, once Tenjin is removed: a session open during the move
 * could still open a deposit, and EverVerb would never see it. One that does
 * not finish here does not undo the move (EverVerb is set up and working) and
 * is not retried: it needs a deposit made mid-move and then a refund that
 * fails. It is kept in the marker; the person is told once, and doctor says so.
 */
async function refundAgain(
  steps: MoveSteps,
): Promise<{ refundsLeft?: string; refundsLeftAtomic?: string }> {
  try {
    await steps.refund();
    return {};
  } catch (err) {
    const atomic = (err as { atomic?: unknown }).atomic;
    return {
      refundsLeft: reasonOf(err),
      ...(typeof atomic === 'bigint' && atomic > 0n
        ? { refundsLeftAtomic: atomic.toString() }
        : {}),
    };
  }
}

/** The line a refund the move could not finish adds to what the person is told. */
function refundLine(marker: Marker): string | null {
  if (marker.refundsLeft === undefined) return null;
  return marker.refundsLeftAtomic !== undefined
    ? `A refund of $${formatUsdDisplay(marker.refundsLeftAtomic)} from the move is not confirmed yet.`
    : 'A refund from the move is not confirmed yet.';
}

/**
 * The move for an install with no runtime of its own: the refunds and the copy
 * (data folder, project settings, keychain entries read back), then the `npm`
 * marker. Tenjin stays where npm put it, routing as before, until the person
 * sets EverVerb up; a deposit it opens meanwhile is refunded by
 * {@link finishNpmMove}, and the spend ledger in the copy misses what it
 * spends meanwhile.
 */
async function moveData(
  ctx: CommandContext,
  steps: MoveSteps,
  everDir: string,
  scopes: Scopes,
  attemptedAt: number,
  now: () => number,
): Promise<{ outcome: MoveOutcome; reason?: string }> {
  const { dataDir } = ctx;
  const journal: MoveJournal = { v: 1, attemptedAt, outcome: 'running', created: {} };
  const save = () => writeJournal(dataDir, journal);
  const created = journal.created;
  await save();
  try {
    await steps.refund();
    await mkdir(everDir, { mode: 0o700 });
    created.dir = true;
    await save();
    await steps.copyData(dataDir, everDir);
    created.projects = [];
    await steps.copyProjects(scopes.projects, async (c) => {
      created.projects!.push(c);
      await save();
    });
    created.secrets = [];
    await steps.copySecrets(dataDir, everDir, async (s) => {
      created.secrets!.push(s);
      await save();
    });
    await writeMarker(dataDir, { v: 1, movedAt: now(), version: 'npm', kind: 'npm' });
    await rm(journalPath(dataDir), { force: true });
    return { outcome: 'moved' };
  } catch (err) {
    const { left: problems, kept } = await undo(created, everDir, steps);
    const reason = reasonOf(
      problems.length === 0
        ? reasonOf(err)
        : `${reasonOf(err)}. Not undone: ${problems.join('; ')}`,
    );
    await writeJournal(dataDir, { v: 1, attemptedAt, outcome: 'failed', reason, created: kept });
    return { outcome: 'failed', reason };
  }
}

/**
 * AN NPM MOVE, FINISHED once the person has set EverVerb up: the second refund
 * pass, for deposits Tenjin opened since the copy (one that does not finish is
 * kept, as after the move), Tenjin
 * removed with its wallet and data kept, the tool names renamed, and the
 * marker turned `done`. Until EverVerb is set up, nothing changes and Tenjin
 * keeps working. A removal that fails is kept on the marker for doctor, and
 * the next Tenjin run tries again: EverVerb, its doctor passing, keeps working
 * meanwhile.
 */
async function finishNpmMove(
  ctx: CommandContext,
  o: {
    env: NodeJS.ProcessEnv;
    home: string;
    now: () => number;
    steps: Partial<MoveSteps> | undefined;
  },
): Promise<{ outcome: MoveOutcome; reason?: string }> {
  const { dataDir } = ctx;
  const marker = await readMarker(dataDir);
  if (marker?.kind !== 'npm') return { outcome: 'already' };
  const steps: MoveSteps = { ...(await realSteps(ctx, o.env, o.home)), ...o.steps };
  let scopes: Scopes;
  try {
    scopes = marker.scopes ?? (await steps.scopes());
    const notYet = await steps.eververbReady(scopes);
    if (notYet !== null) return { outcome: 'waiting', reason: notYet };
  } catch (err) {
    return { outcome: 'waiting', reason: reasonOf(err) };
  }
  // Kept before the removal: once Tenjin is uninstalled, its records name no
  // project, and a retry would rename no project's rules.
  if (marker.scopes === undefined) {
    marker.scopes = scopes;
    await writeMarker(dataDir, marker);
  }
  const left = await refundAgain(steps);
  const written: RewrittenFile[] = [];
  try {
    await steps.removeTenjin();
    await steps.renameTools(scopes.projects, join(moveDir(dataDir), 'backups'), async (f) => {
      written.push(f);
    });
  } catch (err) {
    if (written.length > 0) await steps.restoreTools(written).catch(() => undefined);
    const reason = reasonOf(err);
    await writeMarker(dataDir, { ...marker, finishFailed: reason });
    return { outcome: 'failed', reason };
  }
  const done: Marker = { ...marker, kind: 'done', told: false, ...left };
  delete done.finishFailed;
  await writeMarker(dataDir, done);
  await steps.removeRetiredSkills(scopes.projects).catch(() => undefined);
  return { outcome: 'moved' };
}

/**
 * After an interactive command: try the move, and say so once it has moved.
 * `tenjin update` run by hand says why it did not move too.
 */
export async function moveAfterCommand(
  ctx: CommandContext,
  trigger: 'interactive' | 'manual',
  json: boolean,
  deps: MoveDeps = {},
): Promise<void> {
  try {
    const result = await runEververbMove(ctx, trigger, deps);
    if (result.outcome === 'moved' || result.outcome === 'already') {
      await tellOnce(ctx, json);
    } else if (
      trigger === 'manual' &&
      (result.outcome === 'failed' || result.outcome === 'blocked') &&
      result.reason !== undefined
    ) {
      emitNotice(
        ctx.io,
        `Tenjin did not move to EverVerb: ${result.reason} \`tenjin doctor\` shows this until it moves.`,
        { json },
      );
    }
  } catch {
    // The command's own result stands.
  }
}

/** What an npm move adds once it is finished: npm still holds Tenjin's package. */
const NPM_PACKAGE_LINE = 'You can remove the old package with `npm uninstall -g tenjin-cli`.';

/**
 * {@link MOVED_LINE} (or {@link NPM_MOVED_LINE}), once, to a person at a
 * terminal, with a refund the move could not finish. An npm move says its line
 * when the data is copied, and {@link MOVED_LINE} with {@link NPM_PACKAGE_LINE}
 * once it is finished.
 */
async function tellOnce(ctx: CommandContext, json: boolean): Promise<void> {
  const marker = await readMarker(ctx.dataDir);
  if (marker === null || marker.told === true || json || !ctx.io.isTTY) return;
  const line =
    marker.kind === 'npm'
      ? NPM_MOVED_LINE
      : marker.kind === 'done'
        ? `${MOVED_LINE} ${NPM_PACKAGE_LINE}`
        : MOVED_LINE;
  emitNotice(ctx.io, line, { json });
  const refund = refundLine(marker);
  if (refund !== null) emitNotice(ctx.io, refund, { json });
  await writeMarker(ctx.dataDir, { ...marker, told: true });
}

/** `tenjin doctor`'s line about the move, or null before there is anything to say. */
export async function moveDoctorLine(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | null> {
  if (npmMoveWaiting(dataDir)) {
    const failed = (await readMarker(dataDir))?.finishFailed;
    return failed === undefined
      ? NPM_MOVED_LINE
      : `${NPM_MOVED_LINE} EverVerb is set up, and removing Tenjin failed: ${failed}. The next Tenjin run tries again.`;
  }
  if (hasMoved(dataDir)) {
    const marker = await readMarker(dataDir);
    return marker?.refundsLeft
      ? `${MOVED_LINE} A refund from the move is not confirmed yet: ${marker.refundsLeft}`
      : MOVED_LINE;
  }
  if (env.TENJIN_NO_UPDATE_CHECK === '1') {
    return 'EverVerb: Tenjin is now EverVerb, and TENJIN_NO_UPDATE_CHECK=1 keeps this install from moving by itself. Run `tenjin update` to move it.';
  }
  const blocker = await moveBlocker(dataDir, env, home).catch(() => null);
  if (blocker !== null) {
    return 'off' in blocker
      ? 'EverVerb: Tenjin is now EverVerb, and updates are off here, so this install does not move. Turn them on with `tenjin config set update.mode auto`.'
      : `EverVerb: this install does not move by itself. ${blocker.reason}`;
  }
  const journal = await readJournal(dataDir);
  if (journal === null) return null;
  const when = new Date(journal.attemptedAt).toISOString().slice(0, 16).replace('T', ' ');
  if (journal.outcome === 'waiting') {
    return `EverVerb: the move waits (${journal.reason ?? 'a newer release'}), checked ${when} UTC.`;
  }
  if (journal.outcome === 'failed') {
    return `EverVerb: the move failed at ${when} UTC: ${journal.reason ?? 'no reason recorded'}. Tenjin keeps working and tries again a day later.`;
  }
  return null;
}
