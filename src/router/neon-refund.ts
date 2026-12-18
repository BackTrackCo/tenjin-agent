import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { modelLock } from './model-job';
import { channelKey } from './neon-seller';
import { neonTermsSchema, type NeonTerms } from './neon-terms';
import { CliError } from '../lib/errors';
import { writePrivate } from './store-files';

/**
 * WHERE EACH NEON CHANNEL STANDS, kept with the seller terms its jobs were paid under. A job's
 * end asks the seller for the channel's remainder through the cooperative refund. A refund that
 * fails stays here, with the saved terms, so `eververb refund` asks again, and falls back to the
 * channel's timed on-chain withdrawal, without a new provider lookup: a changed catalog row, a
 * failed lookup or a restart never moves a refund away from the channel the money is in.
 */
const entrySchema = z.object({
  /** The channel's key: the seller's origin and payee. The payer is the wallet. */
  key: z.string(),
  /**
   * The channel's salt, which is part of its identity. Absent is the SDK's own (zero) salt. A
   * channel RETIRED because a voucher left it unsettled is never deposited into again: the next
   * channel of the same payer and seller has a salt of its own, so that voucher has no funds to
   * reach there. The retired entry stays, for a late settlement, the refund and the withdrawal.
   */
  salt: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/)
    .optional(),
  retired: z.boolean().optional(),
  /**
   * Until when a deposit authorization signed for this channel could still reach it (ms): a retired
   * channel is not forgotten before then, whatever its balance reads now.
   */
  holdUntil: z.number().optional(),
  terms: neonTermsSchema,
  jobIds: z.array(z.string()).max(200),
  /**
   * How many times a job has opened this channel to pay on it. A refund in flight writes its result
   * only if no job opened the channel meanwhile: a newer deposit it never saw stays open.
   */
  epoch: z.number().int().default(0),
  /** Jobs whose run has ended since they last sent a call: they no longer use the channel. */
  ended: z.array(z.string()).max(200).default([]),
  state: z.enum(['open', 'refunded', 'empty', 'failed', 'withdrawal_started', 'withdrawn']),
  at: z.number(),
  /** The funded channel's own config, kept from the first call that funded it. */
  channel: z
    .object({
      payer: z.string(),
      receiverAuthorizer: z.string(),
      withdrawDelay: z.number().int().min(1),
      salt: z.string().optional(),
    })
    .optional(),
  /** The last refusal or failure, in words, for the person. */
  note: z.string().max(500).optional(),
  refundedAtomic: z.string().regex(/^\d+$/).optional(),
  transaction: z.string().optional(),
  /** The timed withdrawal: when it was started on chain, in chain seconds, and the amount. */
  withdrawal: z
    .object({
      initiatedAt: z.number(),
      delayS: z.number(),
      amountAtomic: z.string().regex(/^\d+$/),
      transaction: z.string().optional(),
    })
    .optional(),
});
export type ChannelEntry = z.infer<typeof entrySchema>;
const fileSchema = z.object({ version: z.literal(1), channels: z.array(entrySchema) });

const journalPath = (dataDir: string) => join(dataDir, 'neon-channels.json');

/** What the journal may grow to before it is refused rather than read. */
const JOURNAL_MAX_BYTES = 8_000_000;

/**
 * THE JOURNAL, READ STRICTLY. A journal that is absent is empty; one that exists and cannot be
 * read (too big, damaged, or not what this build writes) is NEVER empty: reading it as empty and
 * then writing would erase the salts and saved configs `eververb refund` needs to recover deposits.
 * It is refused with a message, and the file is left as it is.
 */
async function readJournal(dataDir: string): Promise<ChannelEntry[]> {
  const path = journalPath(dataDir);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return undefined;
    },
  );
  if (file === null) return [];
  const unreadable = (why: string) =>
    new CliError(
      'CONFIG_INVALID',
      `The record of Neon channels (${path}) exists but cannot be read (${why}). Nothing was changed and no call was made: it holds what \`eververb refund\` needs to recover deposits, so it is kept as it is. Move it aside only after copying it.`,
    );
  if (file === undefined) throw unreadable('it cannot be opened');
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw unreadable('it is not a regular file');
    if (stat.size > JOURNAL_MAX_BYTES)
      throw unreadable(`it is ${stat.size} bytes, over ${JOURNAL_MAX_BYTES}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse((await file.readFile('utf8')) || 'null');
    } catch {
      throw unreadable('it is not valid JSON');
    }
    const checked = fileSchema.safeParse(parsed);
    if (!checked.success) throw unreadable('it does not match what this build writes');
    return checked.data.channels;
  } finally {
    await file.close().catch(() => undefined);
  }
}

/** The channel a job last paid on, read from the journal without a change: for the dev probe. */
export async function neonChannelOfJob(
  dataDir: string,
  jobId: string,
): Promise<ChannelEntry | undefined> {
  return (await readJournal(dataDir)).filter((entry) => entry.jobIds.includes(jobId)).at(-1);
}

/** What the cooperative refund came to. */
export type RefundResult =
  | { state: 'refunded'; amountAtomic?: string; transaction?: string }
  | { state: 'empty' }
  | { state: 'failed'; note: string };

/** Words the SDK uses when there is nothing to take back. */
const NOTHING = /no remaining balance|requires an existing channel record/i;

/** How long one cooperative refund may take at most, whatever else bounds it. */
export const REFUND_TIMEOUT_MS = 60_000;

/**
 * One cooperative refund, read as a result. It never throws. `signal` bounds it from outside (the
 * job's end gives it a few seconds): it reaches the seller's request, and where a payer ignores it
 * the wait still ends, with a refund that failed and stays on record for `eververb refund`.
 */
export async function cooperativeRefund(
  payer: { refund(signal: AbortSignal): Promise<unknown> },
  signal?: AbortSignal,
): Promise<RefundResult> {
  const bound = AbortSignal.any([
    AbortSignal.timeout(REFUND_TIMEOUT_MS),
    ...(signal ? [signal] : []),
  ]);
  const ended = new Promise<never>((_, reject) => {
    const stop = () =>
      reject(new Error('The refund took too long and was left for `eververb refund`'));
    if (bound.aborted) stop();
    else bound.addEventListener('abort', stop, { once: true });
  });
  ended.catch(() => undefined);
  try {
    const settled = (await Promise.race([payer.refund(bound), ended])) as {
      success?: boolean;
      transaction?: string;
      amount?: string;
      errorReason?: string;
    };
    if (settled.success === false)
      return { state: 'failed', note: settled.errorReason ?? 'The seller did not refund' };
    return {
      state: 'refunded',
      ...(typeof settled.amount === 'string' && /^\d+$/.test(settled.amount)
        ? { amountAtomic: settled.amount }
        : {}),
      ...(typeof settled.transaction === 'string' && settled.transaction.length > 0
        ? { transaction: settled.transaction }
        : {}),
    };
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    return NOTHING.test(note) ? { state: 'empty' } : { state: 'failed', note: note.slice(0, 400) };
  }
}

/** The channel config a funded channel was kept with. */
export type SavedChannel = NonNullable<ChannelEntry['channel']>;

/** The chain a timed withdrawal needs: reads and one transaction, injected so tests need no chain. */
export interface WithdrawChain {
  /** The channel's balance and what the seller has claimed of it. */
  channel(
    terms: NeonTerms,
    saved?: SavedChannel,
  ): Promise<{
    id: string;
    balanceAtomic: bigint;
    claimedAtomic: bigint;
    pendingAtomic: bigint;
    initiatedAt: number;
    delayS: number;
    nowS: number;
  }>;
  /** Starts the withdrawal of `amountAtomic`, and returns the transaction. */
  initiate(terms: NeonTerms, amountAtomic: bigint, saved?: SavedChannel): Promise<string>;
  /** Finishes a withdrawal whose delay has passed, and returns the transaction. */
  finalize(terms: NeonTerms, saved?: SavedChannel): Promise<string>;
}

export type NeonRefundsOptions = {
  dataDir: string;
  /** The payer of one seller's saved terms. It deposits nothing. */
  payer: (terms: NeonTerms, salt?: string) => { refund(signal: AbortSignal): Promise<unknown> };
  /**
   * Whether a job's runner is alive (the job store's runner lock). A job with no live runner
   * never holds a channel back, so a crashed job cannot block a refund for ever. Where this
   * throws, the job counts as live: the refund waits, and `eververb refund` still returns it.
   */
  live?: (jobId: string) => Promise<boolean>;
  /**
   * Resolves what the jobs of a provably finished channel left unknown, before its entry is
   * forgotten (`resolveNeonVoucherCalls`). False where something could not be written: the entry
   * then stays, and the next pass tries again.
   */
  resolve?: (finished: {
    channelId: string;
    claimedAtomic: bigint;
    jobIds: string[];
  }) => Promise<boolean>;
  now?: () => number;
};

export class NeonRefunds {
  constructor(private options: NeonRefundsOptions) {}
  private now() {
    return (this.options.now ?? Date.now)();
  }

  async entries(): Promise<ChannelEntry[]> {
    return readJournal(this.options.dataDir);
  }
  private async change(
    update: (channels: ChannelEntry[]) => ChannelEntry[] | Promise<ChannelEntry[]>,
  ) {
    const path = journalPath(this.options.dataDir);
    await modelLock(`${path}.lock`, async () => {
      const channels = await update(await this.entries());
      await writePrivate(path, JSON.stringify({ version: 1, channels }));
    });
  }

  /**
   * A job paid on this channel: it is on record before any money moves, under the job's terms.
   * It names the channel's salt. Only journals from before salts were added can have none.
   */
  async open(jobId: string, terms: NeonTerms): Promise<{ salt?: string }> {
    const key = channelKey(terms);
    let salt: string | undefined;
    await this.change((channels) => {
      const known = channels.find((entry) => entry.key === key);
      if (!known) {
        // EVERY NEW CHANNEL HAS A SALT OF ITS OWN, never the SDK's zero one: a voucher left on an
        // earlier channel of this payer and seller has no expiry, and a channel that reused its
        // identity (after its entry was forgotten) would put new funds in its reach. Nothing here
        // depends on a record that can be pruned or lost.
        salt = `0x${randomBytes(32).toString('hex')}`;
        return [
          ...channels,
          {
            key,
            terms,
            jobIds: [jobId],
            ended: [],
            epoch: 1,
            state: 'open' as const,
            at: this.now(),
            ...(salt ? { salt } : {}),
          },
        ];
      }
      salt = known.salt;
      return channels.map((entry) =>
        entry.key !== key
          ? entry
          : {
              ...entry,
              // The terms the money went under stay the ones a refund uses.
              jobIds: [...new Set([...entry.jobIds, jobId])].slice(-200),
              // It sends again, so it uses the channel again.
              ended: entry.ended.filter((id) => id !== jobId),
              epoch: entry.epoch + 1,
              state: entry.state === 'withdrawal_started' ? entry.state : ('open' as const),
              // The channel is used again: what the last refund returned is no longer its state.
              ...(entry.state === 'withdrawal_started'
                ? {}
                : { refundedAtomic: undefined, transaction: undefined }),
              at: this.now(),
            },
      );
    });
    return salt === undefined ? {} : { salt };
  }

  /**
   * RETIRES THE CHANNEL A VOUCHER LEFT UNSETTLED. A voucher is a claim on the channel with no
   * expiry and no nonce: any signed voucher whose amount is above what was claimed and within
   * the channel's balance can be claimed, the highest first, and a later voucher with a lower
   * amount does not void it. A deposit into the same channel would put funds in its reach, so
   * the channel is never deposited into again: its entry is renamed and kept (its jobs, its
   * saved config and salt, its state), and the next call opens a channel with a salt of its own.
   * The refund and the timed withdrawal still reach the retired channel. `holdUntilMs` is when a
   * deposit authorization signed for it can no longer arrive.
   */
  async retire(terms: NeonTerms, salt: string | undefined, holdUntilMs?: number): Promise<void> {
    const key = channelKey(terms);
    await this.change((channels) =>
      channels.map((entry) => {
        if (entry.salt !== salt || channelKey(entry.terms) !== key) return entry;
        const held =
          holdUntilMs === undefined
            ? entry
            : { ...entry, holdUntil: Math.max(entry.holdUntil ?? 0, holdUntilMs) };
        return entry.retired
          ? held
          : { ...held, key: `${key}.${salt ?? 'zero'}`, retired: true, at: this.now() };
      }),
    );
  }

  private async updateActive(
    terms: NeonTerms,
    salt: string | undefined,
    update: (entry: ChannelEntry) => ChannelEntry,
  ) {
    const key = channelKey(terms);
    await this.change((channels) => {
      const active = channels.find((entry) => entry.key === key && entry.salt === salt);
      if (!active) throw new Error('The Neon channel was retired before the payment was sent');
      return channels.map((entry) => (entry === active ? update(entry) : entry));
    });
  }

  /**
   * Keeps the config of the channel a job funded. The first one saved stays: a later call whose
   * seller names another receiver authorizer or delay is not the channel the money is in.
   */
  async saveChannel(
    terms: NeonTerms,
    salt: string | undefined,
    channel: SavedChannel,
  ): Promise<void> {
    await this.updateActive(terms, salt, (entry) =>
      entry.channel ? entry : { ...entry, channel: salt ? { ...channel, salt } : channel },
    );
  }

  /** Keeps every deposit's deadline before sending it, even when the caller cannot record the reply. */
  async holdDeposit(
    terms: NeonTerms,
    salt: string | undefined,
    holdUntilMs: number,
  ): Promise<void> {
    await this.updateActive(terms, salt, (entry) => ({
      ...entry,
      holdUntil: Math.max(entry.holdUntil ?? 0, holdUntilMs),
    }));
  }

  private async record(key: string, result: RefundResult, epoch: number) {
    await this.change((channels) =>
      channels.map((entry) =>
        // A job that opened the channel since this refund began has put money in it that this
        // result knows nothing of: the channel stays open.
        entry.key !== key || entry.epoch !== epoch
          ? entry
          : {
              ...entry,
              state: result.state,
              at: this.now(),
              ...(result.state === 'failed' ? { note: result.note } : { note: undefined }),
              // What an earlier refund returned is not this result's: only a refund that happened now
              // names an amount and a transaction.
              refundedAtomic:
                result.state === 'refunded' && result.amountAtomic
                  ? result.amountAtomic
                  : undefined,
              transaction:
                result.state === 'refunded' && result.transaction ? result.transaction : undefined,
            },
      ),
    );
  }

  /**
   * THE END OF A RUN: the jobs that ended are marked, and each channel they paid on is asked for
   * its remainder ONLY IF no other job of it still runs. The last job to end does the refund: one
   * that ends while another job uses the channel leaves the remainder to that one. The marks and
   * the count are read and written under the journal's lock, so two jobs ending together cannot
   * both see the other alive. A job with no live runner does not count. Never throws: a refund
   * that fails stays on record as `failed`, for `eververb refund`.
   */
  async settle(jobIds: readonly string[], signal: AbortSignal): Promise<ChannelEntry[]> {
    const ids = new Set(jobIds);
    const due: ChannelEntry[] = [];
    await this.change(async (channels) => {
      const next: ChannelEntry[] = [];
      for (const entry of channels) {
        if (!entry.jobIds.some((id) => ids.has(id))) {
          next.push(entry);
          continue;
        }
        const ended = [...new Set([...entry.ended, ...entry.jobIds.filter((id) => ids.has(id))])];
        let blocked = false;
        for (const id of entry.jobIds) {
          if (ended.includes(id)) continue;
          try {
            if (await (this.options.live?.(id) ?? Promise.resolve(false))) blocked = true;
          } catch {
            blocked = true;
          }
        }
        const updated = { ...entry, ended: ended.slice(-200) };
        next.push(updated);
        if (!blocked && (entry.state === 'open' || entry.state === 'failed')) due.push(updated);
      }
      return next;
    });
    for (const entry of due)
      await this.record(
        entry.key,
        await cooperativeRefund(this.options.payer(entry.terms, entry.salt), signal),
        entry.epoch,
      );
    return this.entries();
  }

  /** Whether a job that has not ended still pays from this channel: its runner is alive. */
  private async inUse(entry: ChannelEntry): Promise<boolean> {
    for (const id of entry.jobIds) {
      if (entry.ended.includes(id)) continue;
      try {
        if (await (this.options.live?.(id) ?? Promise.resolve(false))) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  /**
   * `eververb refund`: every channel that still holds a remainder is asked again from its saved
   * terms. Where the seller does not answer and a chain is given, the channel's timed withdrawal
   * starts, or finishes once its delay has passed. Nothing here reads the catalog.
   */
  async retry(chain?: WithdrawChain): Promise<ChannelEntry[]> {
    for (const entry of await this.entries()) {
      const complete =
        entry.state === 'refunded' || entry.state === 'empty' || entry.state === 'withdrawn';
      if (complete && (!entry.retired || !entry.channel || !chain)) continue;
      // The same rule as a job's end: a channel a live job in another session pays from is left
      // alone, whether for a refund or for a withdrawal that would pull its money out from under it.
      if (await this.inUse(entry)) {
        await this.change((channels) =>
          channels.map((c) =>
            c.key === entry.key
              ? {
                  ...c,
                  note: 'A Neon job still pays from this channel. Run `eververb refund` again when it ends.',
                }
              : c,
          ),
        );
        continue;
      }
      let pendingWithdrawal = entry.state === 'withdrawal_started';
      if (complete && chain) {
        // A previously signed deposit can land after a refund or withdrawal completed.
        const seen = await chain.channel(entry.terms, entry.channel).catch(() => undefined);
        if (!seen || (seen.balanceAtomic <= seen.claimedAtomic && seen.pendingAtomic === 0n))
          continue;
        pendingWithdrawal = seen.pendingAtomic > 0n;
      }
      if (!pendingWithdrawal) {
        const result = await cooperativeRefund(this.options.payer(entry.terms, entry.salt));
        await this.record(entry.key, result, entry.epoch);
        if (result.state === 'refunded' || (result.state === 'empty' && !entry.retired)) continue;
      }
      if (chain) await this.withdraw(entry, chain);
    }
    await this.prune(chain).catch(() => 0);
    return this.entries();
  }

  /**
   * FORGETS WHAT IS PROVABLY FINISHED, so retired channels do not pile up. A retired channel is
   * never deposited into again, so it has nothing left to recover when the chain shows that its
   * balance equals what was claimed and that no withdrawal is pending: nothing unclaimed is in it
   * and nothing is on its way out, and no deposit authorization signed for it can still arrive
   * (`holdUntil` has passed by the chain's own time, at the block of the read: the token refuses
   * an authorization at or past its `validBefore`, and this machine's clock can run ahead of the
   * chain) and no job of it is live: an empty channel does not prove that a late deposit will not
   * land. That proof is a chain read (`channels` and `pendingWithdrawals`), made here, and a read
   * with no block time proves nothing. A retired channel with no saved config never had a payment
   * created for it, so it never held anything. A channel the read cannot prove stays.
   */
  async prune(chain?: WithdrawChain): Promise<number> {
    const finished = new Map<string, ChannelEntry>();
    for (const entry of await this.entries()) {
      if (!entry.retired) continue;
      if (!entry.channel) {
        finished.set(entry.key, entry);
        continue;
      }
      // No job of it is live. The local clock only saves a read while an authorization is surely
      // still valid: the chain's time below is what proves it expired.
      if (!chain || (entry.holdUntil ?? 0) > this.now() || (await this.inUse(entry))) continue;
      try {
        const seen = await chain.channel(entry.terms, entry.channel);
        // Every deposit authorization signed for it is past its expiry on the chain.
        if (!(seen.nowS > 0) || seen.nowS * 1000 < (entry.holdUntil ?? 0)) continue;
        if (seen.balanceAtomic !== seen.claimedAtomic || seen.pendingAtomic !== 0n) continue;
        // THE PROOF, BEFORE IT IS FORGOTTEN: the seller can never claim more of this channel than
        // it has, so a voucher of it that began at that total was charged nothing.
        if (
          this.options.resolve &&
          !(await this.options
            .resolve({
              channelId: seen.id,
              claimedAtomic: seen.claimedAtomic,
              jobIds: entry.jobIds,
            })
            .catch(() => false))
        )
          continue;
        finished.set(entry.key, entry);
      } catch {
        // Unproven stays.
      }
    }
    if (finished.size === 0) return 0;
    let removed = 0;
    await this.change((channels) =>
      channels.filter((entry) => {
        const checked = finished.get(entry.key);
        // A call may extend the hold while the chain read is in flight.
        if (!checked || entry.holdUntil !== checked.holdUntil) return true;
        removed += 1;
        return false;
      }),
    );
    return removed;
  }

  private async withdraw(entry: ChannelEntry, chain: WithdrawChain) {
    const set = (patch: Partial<ChannelEntry>) =>
      this.change((channels) =>
        channels.map((c) => (c.key === entry.key ? { ...c, ...patch, at: this.now() } : c)),
      );
    try {
      const seen = await chain.channel(entry.terms, entry.channel);
      if (seen.pendingAtomic > 0n && seen.initiatedAt > 0) {
        if (seen.nowS < seen.initiatedAt + seen.delayS) {
          await set({
            state: 'withdrawal_started',
            withdrawal: {
              initiatedAt: seen.initiatedAt,
              delayS: seen.delayS,
              amountAtomic: seen.pendingAtomic.toString(),
              ...(entry.withdrawal?.transaction
                ? { transaction: entry.withdrawal.transaction }
                : {}),
            },
          });
          return;
        }
        const transaction = await chain.finalize(entry.terms, entry.channel);
        await set({
          state: 'withdrawn',
          transaction,
          refundedAtomic: seen.pendingAtomic.toString(),
        });
        return;
      }
      const left = seen.balanceAtomic - seen.claimedAtomic;
      if (left <= 0n) {
        await set({ state: 'empty' });
        return;
      }
      const transaction = await chain.initiate(entry.terms, left, entry.channel);
      await set({
        state: 'withdrawal_started',
        withdrawal: {
          initiatedAt: seen.nowS,
          delayS: seen.delayS,
          amountAtomic: left.toString(),
          transaction,
        },
      });
    } catch (error) {
      await set({
        state: 'failed',
        note: `The channel withdrawal failed: ${error instanceof Error ? error.message : String(error)}`.slice(
          0,
          400,
        ),
      });
    }
  }
}
