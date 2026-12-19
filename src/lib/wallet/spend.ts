import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../atomic-json';
import { withFileLock } from '../lock';
import { spendLedgerPath } from '../paths';
import {
  DEFAULT_WINDOW_MS,
  emptyLedger,
  readLedger,
  RESERVATION_TTL_MS,
  spentOf,
  type Ledger,
  type Reservation,
} from '../spend-ledger';
import {
  evaluateSpendPolicy,
  type PolicyReason,
  type SpendDecision,
  type SpendPolicy,
  type PaymentMode,
} from '../policy';
import type { PolicyEnforcement } from './provider';

/**
 * The spend-policy enforcement seam, deliberately in the WALLET PROVIDER layer,
 * BEFORE any signing/payment path, so a future hosted provider (Privy, B5)
 * inherits it: policy moves provider-side by swapping this local authorizer for
 * one the hosted signer enforces. The local authorizer is `client-only` (any
 * process that runs the CLI can edit config or the ledger), and it says so.
 *
 * sessionBudget is enforced ATOMICALLY across the per-command CLI processes an
 * agent spawns: `authorize` takes the file lock and, when a spend may proceed,
 * writes a pending RESERVATION that counts against the budget immediately. Two
 * concurrent authorizations therefore each see the other's reservation and the
 * second is denied, closing the check-then-pay TOCTOU. `commit` finalizes a
 * reservation into committed spend after settlement; `release` drops an unused
 * one (a decline or a failed payment). A reservation left dangling (a crash
 * between authorize and commit) self-expires after RESERVATION_TTL_MS.
 */

export interface SpendRequest {
  mode?: PaymentMode;
  amountAtomic: bigint;
  creator: string;
  /** The caller's `--max-price` cap, if any. */
  maxPriceAtomic?: bigint;
  /**
   * THE SAME-TURN DUPLICATE GUARD. An opaque identity for the request being
   * paid for (its destination and its exact arguments), recorded on the
   * reservation. A second authorization carrying a key an unexpired reservation
   * already holds is DENIED rather than reserved, so one in-flight payment can
   * never become two because a caller retried, a harness re-fired, or a second
   * process asked for the same thing. Same lock and same file as the budget, so
   * the check is atomic across the per-command processes an agent spawns; the
   * reservation TTL is what bounds "same turn". Omit it and nothing changes.
   */
  requestKey?: string;
}

export interface SpendAuthorization {
  decision: SpendDecision;
  reason: PolicyReason;
  message: string;
  amountAtomic: bigint;
  sessionSpentAtomic: bigint;
  sessionBudgetAtomic: bigint | null;
  policyEnforcement: PolicyEnforcement;
  /** The pending reservation to commit (on settlement) or release (on abort).
   *  Present when the spend may proceed, including an unlimited budget. */
  reservationId?: string;
}

export interface SpendAuthorizer {
  policyEnforcement: PolicyEnforcement;
  /** Evaluate a spend against policy + the rolling session ledger, atomically
   *  reserving budget when the spend may proceed. */
  authorize(req: SpendRequest): Promise<SpendAuthorization>;
  /**
   * Finalize a reservation into committed spend after settlement. Runs only
   * post-settlement, so `amountAtomic` is authoritative: if the reservation
   * TTL-expired mid-confirm (a human can out-wait RESERVATION_TTL_MS at the
   * prompt), the settled amount is still recorded rather than silently lost
   * from the rolling budget.
   */
  commit(
    reservationId: string | undefined,
    amountAtomic: bigint,
    /** What the counterparty reported actually taking, when it said so at all.
     *  Omitted means "assume it took what was authorized", the conservative
     *  reading every caller had before the router began waiving fees. */
    opts?: {
      settledAtomic?: bigint;
      mode?: PaymentMode;
      nonce?: string;
      /** What counts against the budget, in place of the reservation's own amount: the
       *  reservation is replaced by it in the same ledger update. For a payment whose
       *  real charge is below the ceiling it reserved. */
      exposureAtomic?: bigint;
    },
  ): Promise<void>;
  /** Drop an unused reservation (a decline, a 409, or a failed payment). */
  release(reservationId: string | undefined): Promise<void>;
  /**
   * KEEP ONE LIVE RESERVATION for RESERVATION_TTL_MS from now, for a payment whose call is still
   * running: a Neon stream has no limit on its total time. It never makes a reservation and never
   * changes an amount. A reservation already committed, released or expired is left as it is,
   * and nothing is written. A crash still loses the hold RESERVATION_TTL_MS after the last
   * renewal. Optional, so an authorizer that cannot renew keeps the plain expiry.
   */
  renew?(reservationId: string | undefined): Promise<void>;
}

export interface LocalSpendAuthorizerDeps {
  dir: string;
  policy: SpendPolicy;
  /** Rolling window length (ms); default 24h. Injectable for tests. */
  windowMs?: number;
  /** Clock seam for deterministic window tests. */
  now?: () => number;
  /**
   * Called at most ONCE per authorizer when the ledger file exists but cannot be
   * read back. The reset below is fail-open by design, and a silent one hands back
   * budget the operator believes is already spent — so the caller gets to say so.
   */
  onCorrupt?: (reason: string) => void;
}

export function createLocalSpendAuthorizer(
  deps: LocalSpendAuthorizerDeps,
): SpendAuthorizer & Required<Pick<SpendAuthorizer, 'renew'>> {
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  const now = deps.now ?? Date.now;
  const path = spendLedgerPath(deps.dir);
  const lockPath = `${path}.lock`;
  // One notice per authorizer: authorize and commit each read the file, and the
  // reset is not persisted until something is written, so an unlatched warning
  // would fire twice for the same broken file within one command.
  let warnedCorrupt = false;

  // Roll the window and drop expired reservations; returns the live ledger.
  const freshen = (ledger: Ledger | null, nowMs: number): Ledger => {
    if (ledger === null || nowMs - ledger.windowStartMs >= windowMs) return emptyLedger(nowMs);
    return {
      ...ledger,
      reservations: ledger.reservations.filter((r) => nowMs - r.atMs < RESERVATION_TTL_MS),
    };
  };

  const persist = async (ledger: Ledger): Promise<void> => {
    await writeFileAtomic(path, `${JSON.stringify(ledger, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    });
  };

  async function withLedger<T>(fn: (ledger: Ledger, nowMs: number) => Promise<T> | T): Promise<T> {
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    return withFileLock(lockPath, async () => {
      const nowMs = now();
      const read = await readLedger(path);
      if (read.corrupt !== undefined && !warnedCorrupt) {
        warnedCorrupt = true;
        deps.onCorrupt?.(read.corrupt);
      }
      const ledger = freshen(read.ledger, nowMs);
      return fn(ledger, nowMs);
    });
  }

  return {
    policyEnforcement: 'client-only',
    async authorize(req: SpendRequest): Promise<SpendAuthorization> {
      return withLedger(async (ledger) => {
        const sessionSpentAtomic = spentOf(ledger);
        if (
          req.requestKey !== undefined &&
          ledger.reservations.some((r) => r.requestKey === req.requestKey)
        ) {
          return {
            decision: 'deny',
            reason: 'duplicate_in_flight',
            message:
              'An identical request already holds a reservation in this turn. No second payment was made.',
            amountAtomic: req.amountAtomic,
            sessionSpentAtomic,
            sessionBudgetAtomic: deps.policy.sessionBudgetAtomic,
            policyEnforcement: 'client-only',
          };
        }
        const evaluation = evaluateSpendPolicy(deps.policy, {
          mode: req.mode ?? 'automatic',
          amountAtomic: req.amountAtomic,
          creator: req.creator,
          ...(req.maxPriceAtomic !== undefined ? { maxPriceAtomic: req.maxPriceAtomic } : {}),
          sessionSpentAtomic,
        });
        const base: SpendAuthorization = {
          ...evaluation,
          amountAtomic: req.amountAtomic,
          sessionSpentAtomic,
          sessionBudgetAtomic: deps.policy.sessionBudgetAtomic,
          policyEnforcement: 'client-only',
        };
        // Unlimited budgets still reserve to prevent identical in-flight requests.
        if (evaluation.decision === 'deny') {
          return base;
        }
        const reservation: Reservation = {
          id: randomUUID(),
          mode: req.mode ?? 'automatic',
          amountAtomic: req.amountAtomic.toString(),
          atMs: now(),
          ...(req.requestKey !== undefined ? { requestKey: req.requestKey } : {}),
        };
        await persist({ ...ledger, reservations: [...ledger.reservations, reservation] });
        return { ...base, reservationId: reservation.id };
      });
    },
    async commit(
      reservationId: string | undefined,
      amountAtomic: bigint,
      opts: {
        settledAtomic?: bigint;
        mode?: PaymentMode;
        nonce?: string;
        exposureAtomic?: bigint;
      } = {},
    ): Promise<void> {
      // Record transmitted exposure even if its reservation has expired.
      await withLedger(async (ledger) => {
        const reservation =
          reservationId !== undefined
            ? ledger.reservations.find((r) => r.id === reservationId)
            : undefined;
        const exposure =
          opts.exposureAtomic ??
          (reservation !== undefined ? BigInt(reservation.amountAtomic) : amountAtomic);
        // TWO NUMBERS, ON PURPOSE. The budget keeps counting what left; the
        // settled total records what was taken, and they differ whenever a
        // counterparty waives a fee against an authorization already sent.
        const settled = opts.settledAtomic ?? exposure;
        const settledSoFar = BigInt(ledger.settledAtomic ?? ledger.committedAtomic);
        const mode = reservation ? (reservation.mode ?? 'automatic') : (opts.mode ?? 'automatic');
        await persist({
          ...ledger,
          committedAtomic: (BigInt(ledger.committedAtomic) + exposure).toString(),
          automaticCommittedAtomic: (
            BigInt(ledger.automaticCommittedAtomic ?? ledger.committedAtomic) +
            (mode === 'manual' ? 0n : exposure)
          ).toString(),
          settledAtomic: (settledSoFar + settled).toString(),
          reservations:
            reservationId !== undefined
              ? ledger.reservations.filter((r) => r.id !== reservationId)
              : ledger.reservations,
          // Keyed by the authorization's nonce, so a reconcile that proves it
          // was never charged can release this amount and nothing else.
          ...(opts.nonce !== undefined
            ? {
                exposures: [
                  ...(ledger.exposures ?? []),
                  {
                    nonce: opts.nonce.toLowerCase(),
                    amountAtomic: exposure.toString(),
                    atMs: now(),
                    mode,
                  },
                ],
              }
            : {}),
        });
      });
    },
    async renew(reservationId: string | undefined): Promise<void> {
      if (reservationId === undefined) return;
      // The same lock and write as every other change: a renewal that comes after the commit or
      // the release finds nothing, and writes nothing. The reservation's time is moved, so an
      // older build that reads the same file sees the hold live for as long.
      await withLedger(async (ledger, nowMs) => {
        if (!ledger.reservations.some((r) => r.id === reservationId)) return;
        await persist({
          ...ledger,
          reservations: ledger.reservations.map((r) =>
            r.id === reservationId ? { ...r, atMs: nowMs } : r,
          ),
        });
      });
    },
    async release(reservationId: string | undefined): Promise<void> {
      if (reservationId === undefined) return;
      await withLedger(async (ledger) => {
        if (!ledger.reservations.some((r) => r.id === reservationId)) return;
        await persist({
          ...ledger,
          reservations: ledger.reservations.filter((r) => r.id !== reservationId),
        });
      });
    },
  };
}

/**
 * GIVE BACK A PAYMENT THE CHAIN PROVED WAS NEVER CHARGED: its authorization
 * expired unused. Exactly the exposure recorded under that nonce comes off the
 * committed totals, once; a nonce from an earlier window, from a ledger an
 * older build wrote, or one already released finds nothing and changes
 * nothing. Returns the amount released, or null when the ledger could not be
 * updated, so the caller keeps the payment open and asks again.
 */
export async function releaseUnchargedExposure(
  dir: string,
  nonce: string,
  opts: { now?: () => number; windowMs?: number } = {},
): Promise<bigint | null> {
  const path = spendLedgerPath(dir);
  const nowMs = (opts.now ?? Date.now)();
  try {
    return await withFileLock(`${path}.lock`, async () => {
      const { ledger } = await readLedger(path);
      if (ledger === null || nowMs - ledger.windowStartMs >= (opts.windowMs ?? DEFAULT_WINDOW_MS)) {
        return 0n;
      }
      const key = nonce.toLowerCase();
      const entry = (ledger.exposures ?? []).find((e) => e.nonce === key);
      if (entry === undefined) return 0n;
      const amount = BigInt(entry.amountAtomic);
      const less = (value: string | undefined, fallback: string): string => {
        const current = BigInt(value ?? fallback);
        return (current > amount ? current - amount : 0n).toString();
      };
      await writeFileAtomic(
        path,
        `${JSON.stringify(
          {
            ...ledger,
            committedAtomic: less(ledger.committedAtomic, '0'),
            ...(entry.mode === 'manual'
              ? {}
              : {
                  automaticCommittedAtomic: less(
                    ledger.automaticCommittedAtomic,
                    ledger.committedAtomic,
                  ),
                }),
            settledAtomic: less(ledger.settledAtomic, ledger.committedAtomic),
            exposures: (ledger.exposures ?? []).filter((e) => e.nonce !== key),
          },
          null,
          2,
        )}\n`,
        { mode: 0o600, dirMode: 0o700 },
      );
      return amount;
    });
  } catch {
    return null;
  }
}

/**
 * GIVE BACK WHAT A CONFIRMED REFUND RETURNED. A worker run's own channel was closed and
 * the chain shows its unused deposit back in the wallet. The run's deposits were counted
 * in full as they were sent, under `run.prefix`; what came back comes off the committed
 * totals, so the budget counts what the run cost. Never more than those deposits still
 * count in this window: a refund cannot offset other spend or lift the budget above its
 * size. The run's entries are replaced by one for what it kept (`run.kept`), so a second
 * call for the same run, in this process or after a restart, finds nothing and changes
 * nothing, and so does one after the window rolled. Returns the amount given back, or
 * null when the ledger could not be updated, so the caller keeps the refund pending.
 */
export async function creditRefundedExposure(
  dir: string,
  run: { prefix: string; kept: string },
  refundedAtomic: bigint,
  opts: { now?: () => number; windowMs?: number } = {},
): Promise<bigint | null> {
  const path = spendLedgerPath(dir);
  const nowMs = (opts.now ?? Date.now)();
  try {
    return await withFileLock(`${path}.lock`, async () => {
      const { ledger } = await readLedger(path);
      if (ledger === null || nowMs - ledger.windowStartMs >= (opts.windowMs ?? DEFAULT_WINDOW_MS)) {
        return 0n;
      }
      const exposures = ledger.exposures ?? [];
      // A run's deposits are automatic. Anything else under its prefix is not its deposit.
      const own = exposures.filter((e) => e.nonce.startsWith(run.prefix) && e.mode !== 'manual');
      if (own.length === 0) return 0n;
      const counted = own.reduce((sum, e) => sum + BigInt(e.amountAtomic), 0n);
      const amount = refundedAtomic < counted ? refundedAtomic : counted;
      const less = (value: string | undefined, fallback: string): string => {
        const current = BigInt(value ?? fallback);
        return (current > amount ? current - amount : 0n).toString();
      };
      await writeFileAtomic(
        path,
        `${JSON.stringify(
          {
            ...ledger,
            committedAtomic: less(ledger.committedAtomic, '0'),
            automaticCommittedAtomic: less(ledger.automaticCommittedAtomic, ledger.committedAtomic),
            settledAtomic: less(ledger.settledAtomic, ledger.committedAtomic),
            exposures: [
              ...exposures.filter((e) => !own.includes(e)),
              ...(counted > amount
                ? [
                    {
                      nonce: run.kept,
                      amountAtomic: (counted - amount).toString(),
                      atMs: nowMs,
                      mode: 'automatic' as const,
                    },
                  ]
                : []),
            ],
          },
          null,
          2,
        )}\n`,
        { mode: 0o600, dirMode: 0o700 },
      );
      return amount;
    });
  } catch {
    return null;
  }
}

export { readSpendSummary, type SpendSummary } from '../spend-ledger';
