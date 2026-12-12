import type { ChainRead, LatestBlockRead } from './routing-payer';
import { mkdir, stat } from 'node:fs/promises';
import type { Hex } from 'viem';
import { join } from 'node:path';
import { z } from 'zod';
import type { CommandContext } from '../context';
import { CliError } from '../lib/errors';
import { canonicalHash } from '../lib/request-schema';
import { resolveContextSettings } from '../lib/settings';
import { admitPlan } from '../lib/spend-plan';
import type { SpendAuthorizer, WalletProvider } from '../lib/wallet';
import { modelLock, ModelJobStore, type ModelJob } from './model-job';
import { modelSettings, NEON_ROUTER_ORIGIN } from './model-settings';
import { ModelCallFailed, ModelWorkerStopped } from './model-worker-control';
import { appendPaidRecord, recordedSent, resolveVoucherRow } from './paid';
import { releaseUnchargedExposure } from '../lib/wallet/spend';
import { readJsonFile, writePrivate } from './store-files';
import {
  BatchSeller,
  channelDirectory,
  channelKey,
  neonVoucherKey,
  unspentInChannel,
  type BatchSellerOptions,
  type PaymentApproval,
  type SignedDeposit,
  ChannelDepositRefused,
  PayeeMismatch,
} from './neon-seller';
import {
  capturedRequest,
  chatBody,
  chatUsage,
  fittingNeonTokens,
  inputSplit,
  messageOf,
  NEON_CAPTURE_ENV,
  NEON_CLASSIFIER_EFFORT,
  NEON_DEFAULT_EFFORT,
  NEON_EFFORTS,
  NEON_TURN_FLOOR_TOKENS,
  NEON_STREAM_IDLE_MS,
  NEON_TURN_MAX_TOKENS,
  NEON_FUNDING_PROMPT,
  NEON_FUNDING_TOKENS,
  NEON_MODEL_MAX_TOKENS,
  NEON_WINDOW_MAX_TOKENS,
  neonMeteredAtomic,
  neonPeakQuoteAtomic,
  NeonNoText,
  NeonReplyInvalid,
  replyOfBody,
  type NeonEffort,
  type NeonUsage,
  type ThoughtCarry,
} from './neon-chat';
import { neonHost, neonTermsSchema, type NeonTerms } from './neon-terms';
import { NeonRefunds } from './neon-refund';
import { channelConfigOf, type WithdrawDeps } from './neon-withdraw';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { neonLimits, neonRoom } from './neon-room';
import { NeonStreamCut, readChatStream } from './neon-stream';
import { isDisplayEvent, type StreamEvent } from './model-stream';
import type { PinnedFetchOptions } from './pinned-fetch';

/**
 * How long a run's end waits for the channel refund before it delivers the result. A refund that
 * does not finish stays on record as failed, for `tenjin refund`.
 */
export const NEON_CLOSE_MS = 15_000;

/** The task class every Neon job is recorded under: the worker takes writing jobs. */
export const NEON_TASK_CLASS = 'writing';
/** Calls kept in one job's record: a job has no turn limit, its ceiling is the bound. */
const CALLS_KEPT = 2_000;

const callSchema = z.object({
  n: z.number().int().positive(),
  at: z.number(),
  /** The tokens the seller reported for the call; zero where it reported none. */
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  /** Where the input tokens went, shared by bytes: the system part, the tools, the messages. */
  systemTokens: z.number().optional(),
  toolsTokens: z.number().optional(),
  messageTokens: z.number().optional(),
  /** The model that answered the call, as it was asked for. */
  model: z.string().optional(),
  /** Thought tokens counted in the output, where the seller reports them. */
  reasoningTokens: z.number().optional(),
  /** The request body's size in bytes: a revision's history is at least this big again. */
  bytes: z.number().optional(),
  /** The `max_tokens` the call asked for: what the seller's quote was sized by. */
  maxTokens: z.number(),
  /** What the seller quoted and the wallet signed, atomic USDC. */
  quotedAtomic: z.string().regex(/^\d+$/),
  /** What settled: the quote when the chain or the seller's receipt shows it, else null. */
  settledAtomic: z.string().regex(/^\d+$/).nullable(),
  settlement: z.enum(['settled', 'unknown']),
  ok: z.boolean(),
  /** The settled amount is the usage priced by the row's rule: a streamed reply names no charge. */
  metered: z.literal(true).optional(),
  /** The edge's id of the reply (`cf-ray`), what the seller's support finds a call by. */
  ray: z.string().max(100).optional(),
  /**
   * The seller's corrective 402 made the payment be signed again: the channel's local record did
   * not match what the seller had charged. After a streamed call is recorded, the next call of the
   * channel should never need it.
   */
  corrected: z.literal(true).optional(),
  /**
   * The chain read of a streamed call's deposit after its reply ended: whether the token shows
   * the deposit used (`landed`), unused after the chain passed its expiry (`expired`), or neither
   * within the read's bound (`unknown`), and how long the read took (ms).
   */
  depositRead: z
    .object({
      outcome: z.enum(['landed', 'expired', 'unknown']),
      ms: z.number().nonnegative(),
    })
    .optional(),
  /**
   * Nothing was charged for the call, by proof: the chain shows the deposit it needed expired
   * unused. Its `settledAtomic` is 0.
   */
  notCharged: z.literal(true).optional(),
  /** When a call left uncertain can be proven unpaid (ms): its deposit authorization's expiry. */
  resolvesAt: z.number().optional(),
  /**
   * The voucher of a call whose charge is not known, where no deposit authorization can prove it
   * unused: its channel, the most it lets the seller claim of that channel in total, and the key
   * its spend is counted under. The channel's provable end resolves it.
   */
  voucher: z
    .object({
      channelId: z.string().max(100),
      maxClaimableAtomic: z.string().regex(/^\d+$/),
      key: z.string().max(200),
    })
    .optional(),
  /**
   * How a streamed reply that did not complete ended: why, how many bytes of its text are kept
   * beside the job, and when its last byte came (ms after the call started; none where no byte
   * came). It shows whether a stream stopped early and then idled, or ran to its end.
   */
  cut: z
    .object({
      end: z.enum(['error', 'lost', 'idle', 'too_large']),
      partialBytes: z.number().int().nonnegative(),
      lastByteMs: z.number().nonnegative().optional(),
    })
    .optional(),
  ms: z.number(),
  txHash: z.string().optional(),
});
export type NeonCall = z.infer<typeof callSchema>;

/**
 * The statuses of a time limit on the seller's side: its edge's (524 after about 127 s of
 * silence, 522) and its gateway's (504, and the 502 `upstream_error` it gives when the model
 * did not answer in time).
 */
const TIMEOUT_STATUSES = new Set([502, 504, 522, 524]);

/** Where the text of a Neon call that ended the job is kept, in the Tenjin data folder. */
export const neonPartialFile = (jobId: string, n: number) =>
  `model-jobs/${jobId}.neon-partial-${n}.txt`;

/**
 * WHAT THE CALLER IS TOLD when a reply ended after the seller's payment window closed: the seller
 * served it and could not take the deposit that was to pay for it. The parent agent reads it as
 * the job's end, with the full path of the file that keeps the reply's text, as this machine names
 * it at run time. `read`: the worker was given the reply as it arrived (it asked for a stream).
 * A call it did not stream, such as a classifier's request, was never passed on.
 */
export const neonPaymentNotTaken = (path: string, read = false) =>
  read
    ? `The seller could not take the payment for this reply, because the reply ended after its payment window closed, so the reply may not have been paid for. The worker read the reply as it arrived, then its turn ended in an error and the job ended. Its text is kept in \`${path}\`.`
    : `The seller could not take the payment for this reply, because the reply ended after its payment window closed. The reply may not have been paid for, so Tenjin did not pass it on. Its text is kept in \`${path}\`.`;
/**
 * What the caller is told when the seller refused a call's voucher with a 402. The seller still
 * holds the signed voucher, so the call stays counted. The parent agent reads it as the job's end.
 */
/**
 * What the parent reads of a paid call whose reply stream ended before it was complete: the
 * stream's own cause (the seller's error code and words, bounded and on one line), that the call
 * stays counted, and the full path of the text that arrived.
 */
export const neonStreamCutEnd = (cause: string, path?: string) =>
  `${cause
    .replace(/[\s`]+/g, ' ')
    .slice(0, 300)
    .replace(
      /[.\s]+$/,
      '',
    )}. The call was paid, so it stays counted against the spend limits until its charge is read. ${path ? `The text that arrived is kept in \`${path}\`.` : 'No text arrived.'}`;

/**
 * WHAT THE PARENT READS WHEN THE WORKER'S OWN CHECK STOPS A LONG TURN AFTER THE CALL THAT FUNDED
 * ITS CHANNEL: the check's own words, that the turn was not sent and nothing more was signed, and
 * where the money of the funding call is.
 */
export const neonCheckRefused = (why: string) =>
  `The worker's own check stopped its next model call after the call that funded the channel: ${why
    .slice(0, 300)
    .replace(
      /[.\s]+$/,
      '',
    )}. That turn was not sent, and nothing more was signed for it. The call that funded the channel keeps its own count, and what is left in the channel comes back with the refund when the job ends.`;

export const NEON_VOUCHER_REFUSED =
  "The seller refused the payment for this call and served nothing. The seller holds a signed voucher for it, so the call stays counted against the spend limits until the day's window rolls. Tenjin does not use that payment channel again.";

/**
 * A NEON JOB'S RECORD, kept with the job's other records (`model-jobs/<id>.neon.json`) so a
 * later step can compute the mean settled spend per writing job: the task class, the calls
 * with their tokens, `max_tokens` and quoted and settled amounts, and the job's wall time.
 * It also holds the thought signatures of the job's tool calls, which a continuation needs.
 */
const recordSchema = z.object({
  version: z.literal(1),
  jobId: z.string(),
  taskClass: z.literal(NEON_TASK_CLASS),
  startedAt: z.number(),
  /** Time workers of this job ran, summed over its runs. */
  wallMs: z.number(),
  /** Every amount signed, uncertain ones included: what counts against the job's ceiling. */
  spentAtomic: z.string().regex(/^\d+$/),
  /** Room the person approved beyond the ceiling, one more ceiling at a time (`approve`). */
  grantedAtomic: z.string().regex(/^\d+$/).default('0'),
  /** Approved room already spent on a payment over the per-call limit: an approval is spent once. */
  approvedSpentAtomic: z.string().regex(/^\d+$/).default('0'),
  /** The quote a first draft waits on: until the person's yes is recorded, the job does not run. */
  awaiting: z.string().optional(),
  /** What the last call that did not fit would have needed, measured from its real request. */
  needAtomic: z.string().regex(/^\d+$/).optional(),
  settledAtomic: z.string().regex(/^\d+$/),
  calls: z.array(callSchema),
  signatures: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  /** The last few reasons a call was not sent, for finding why a job ended without one. */
  notSent: z.array(z.string().max(300)).max(5).default([]),
  /** Paid calls whose reply the worker did not get whole: its request had closed (`undelivered`). */
  undelivered: z.array(z.number().int().positive()).max(CALLS_KEPT).default([]),
});
export type NeonRecord = z.infer<typeof recordSchema>;

export const neonRecordPath = (dataDir: string, jobId: string) =>
  join(dataDir, 'model-jobs', `${jobId}.neon.json`);

export const freshNeonRecord = (jobId: string, startedAt: number): NeonRecord => ({
  version: 1,
  jobId,
  taskClass: NEON_TASK_CLASS,
  startedAt,
  wallMs: 0,
  spentAtomic: '0',
  grantedAtomic: '0',
  approvedSpentAtomic: '0',
  settledAtomic: '0',
  calls: [],
  signatures: {},
  notSent: [],
  undelivered: [],
});

export async function readNeonRecord(dataDir: string, jobId: string): Promise<NeonRecord | null> {
  const parsed = recordSchema.safeParse(
    await readJsonFile(neonRecordPath(dataDir, jobId), 4_000_000),
  );
  return parsed.success ? parsed.data : null;
}

/**
 * A job's record, for a write. Absent is null; one that exists and cannot be read is NEVER null,
 * because a fresh record written over it would forget what the job spent and was granted.
 */
async function readNeonRecordForWrite(dataDir: string, jobId: string): Promise<NeonRecord | null> {
  const kept = await readNeonRecord(dataDir, jobId);
  if (kept) return kept;
  const exists = await stat(neonRecordPath(dataDir, jobId)).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
  );
  if (exists)
    throw new CliError(
      'CONFIG_INVALID',
      `The record of Neon job ${jobId} exists but cannot be read. Nothing was changed: it holds what the job spent and was granted, so it is kept as it is.`,
    );
  return null;
}

/** The room a job has left: its ceiling and what the person approved, less what it spent. */
export async function neonRoomLeftAtomic(
  dataDir: string,
  job: Pick<ModelJob, 'id' | 'capAtomic'>,
  maxJobAtomic: bigint,
): Promise<bigint> {
  const record = await readNeonRecord(dataDir, job.id);
  const ceiling = maxJobAtomic < BigInt(job.capAtomic) ? maxJobAtomic : BigInt(job.capAtomic);
  // A job that has made no call has spent nothing: its whole ceiling is left.
  if (!record) return ceiling;
  const left = ceiling + BigInt(record.grantedAtomic) - BigInt(record.spentAtomic);
  return left > 0n ? left : 0n;
}

/** What a job has left of its budget and of what the person approved for it that nothing used. */
export async function neonJobRoom(
  dataDir: string,
  job: Pick<ModelJob, 'id' | 'capAtomic'>,
  maxJobAtomic: bigint,
): Promise<{ jobLeftAtomic: bigint; approvedLeftAtomic: bigint }> {
  const record = await readNeonRecord(dataDir, job.id);
  const jobLeftAtomic = await neonRoomLeftAtomic(dataDir, job, maxJobAtomic);
  const approved = record ? BigInt(record.grantedAtomic) - BigInt(record.approvedSpentAtomic) : 0n;
  return { jobLeftAtomic, approvedLeftAtomic: approved > 0n ? approved : 0n };
}

/**
 * WHAT A DEPOSIT MEETS: the per-call limit, the rolling day's budget and the allowlist, as any
 * payment does. It resolves to nothing where the whole amount is admitted, and to the most the
 * limits admit where it is not, so the deposit can shrink to fit instead of refusing a call that
 * does. A payee the person has not allowed is refused outright.
 */
export function depositAdmitter(options: {
  dataDir: string;
  policy: Parameters<typeof admitPlan>[1]['policy'];
  creator: string;
  now?: () => number;
}): (amountAtomic: bigint, heldAtomic?: bigint) => Promise<bigint | undefined> {
  return async (amountAtomic, heldAtomic) => {
    // `heldAtomic` is what this very call already holds in the ledger as its voucher ceiling: the
    // deposit is the money that backs it, so the call is counted once, not as ceiling plus deposit.
    const admission = await admitPlan([{ amountAtomic, creator: options.creator }], {
      dataDir: options.dataDir,
      policy: options.policy,
      ...(heldAtomic ? { heldAtomic } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    if ('admitted' in admission) return undefined;
    if ('refused' in admission)
      throw new CliError('POLICY_REFUSED', admission.refused.message, {
        details: { reason: 'neon_limits' },
      });
    const { maxAutoSpendAtomic, budgetLeftAtomic } = admission.over;
    const most =
      budgetLeftAtomic !== null && budgetLeftAtomic < maxAutoSpendAtomic
        ? budgetLeftAtomic
        : maxAutoSpendAtomic;
    return most < amountAtomic ? most : amountAtomic - 1n;
  };
}

/**
 * What the next call of a resumed job needs at least, by the same estimate the call is fitted by:
 * the history the last call sent (its size in bytes, or four bytes a token where only tokens were
 * kept), room for the person's note and the context Claude Code adds again (about 20 KB), and one
 * floor-sized turn of output. A revision that cannot afford this would fail at its first call and
 * end its conversation, so it is asked about before it is sent.
 */
export async function neonNextCallNeedAtomic(
  dataDir: string,
  job: Pick<ModelJob, 'id'>,
  terms: Parameters<typeof neonPeakQuoteAtomic>[0],
): Promise<bigint> {
  const record = await readNeonRecord(dataDir, job.id);
  const last = record?.calls.at(-1);
  const history = last?.bytes ?? (last ? last.inputTokens * 4 : 0);
  const estimate = neonPeakQuoteAtomic(
    terms,
    history + NEON_RESUME_MARGIN_BYTES,
    NEON_TURN_FLOOR_TOKENS,
  );
  // A call that did not fit measured its own real request: that is what the next try needs.
  const measured = record?.needAtomic !== undefined ? BigInt(record.needAtomic) : 0n;
  return measured > estimate ? measured : estimate;
}
const NEON_RESUME_MARGIN_BYTES = 20_000;
/**
 * What Claude Code puts around a first draft (its system prompt, the tools and the instruction
 * files): about 16,600 input tokens measured in live runs on a one-line draft. It is the floor the
 * door quotes; the real first request is measured when it is sent, and a call it still does not
 * fit is asked about again on the same worker.
 */
const NEON_FIRST_CONTEXT_BYTES = 70_000;

/**
 * What a job's FIRST call needs at least, by the same estimate: the draft's own size, the context
 * Claude Code adds around it, and one floor-sized turn of output. The door asks about it before
 * anything is sent, so a draft the job could not carry is never started.
 */
export const neonFirstCallNeedAtomic = (
  terms: Parameters<typeof neonPeakQuoteAtomic>[0],
  promptBytes: number,
): bigint =>
  neonPeakQuoteAtomic(terms, promptBytes + NEON_FIRST_CONTEXT_BYTES, NEON_TURN_FLOOR_TOKENS);

/** The quote a queued job waits on, or null where it waits on none. */
export async function neonAwaitingApproval(dataDir: string, jobId: string): Promise<string | null> {
  return (await readNeonRecord(dataDir, jobId))?.awaiting ?? null;
}

/** A queued first draft is not runnable until its quote is approved. */
export async function markNeonAwaiting(dataDir: string, jobId: string, quoteId: string) {
  const path = neonRecordPath(dataDir, jobId);
  await mkdir(join(dataDir, 'model-jobs'), { recursive: true, mode: 0o700 });
  await modelLock(`${path}.lock`, async () => {
    const record =
      (await readNeonRecordForWrite(dataDir, jobId)) ?? freshNeonRecord(jobId, Date.now());
    await writePrivate(path, JSON.stringify({ ...record, awaiting: quoteId }));
  });
}

/** The person approved one more ceiling for a job: its next call may spend it. */
export async function grantNeonRoom(
  dataDir: string,
  jobId: string,
  amountAtomic: bigint,
  quoteId?: string,
) {
  const path = neonRecordPath(dataDir, jobId);
  await mkdir(join(dataDir, 'model-jobs'), { recursive: true, mode: 0o700 });
  await modelLock(`${path}.lock`, async () => {
    // A first call asked about at the door is granted before its job has a record.
    const record =
      (await readNeonRecordForWrite(dataDir, jobId)) ?? freshNeonRecord(jobId, Date.now());
    await writePrivate(
      path,
      JSON.stringify({
        ...record,
        // The matching yes is recorded here, and only now is a queued draft runnable.
        awaiting: record.awaiting === quoteId ? undefined : record.awaiting,
        grantedAtomic: (BigInt(record.grantedAtomic) + amountAtomic).toString(),
      }),
    );
  });
}

/** Spend part of a job's approved room on one payment over the per-call limit, once. */
async function editApproval(
  dataDir: string,
  jobId: string,
  change: (left: bigint) => bigint | null,
) {
  const path = neonRecordPath(dataDir, jobId);
  return modelLock(`${path}.lock`, async () => {
    const record = await readNeonRecord(dataDir, jobId);
    if (!record) return false;
    const left = BigInt(record.grantedAtomic) - BigInt(record.approvedSpentAtomic);
    const next = change(left);
    if (next === null) return false;
    await writePrivate(
      path,
      JSON.stringify({
        ...record,
        approvedSpentAtomic: (BigInt(record.approvedSpentAtomic) + next).toString(),
      }),
    );
    return true;
  });
}

/** One call at a time per job, in this process: the budget is read, then spent, in order. */
const chains = new Map<string, Promise<unknown>>();
function inOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  const turn = (chains.get(key) ?? Promise.resolve()).then(run, run);
  const settled = turn.catch(() => undefined);
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return turn;
}

/** One call in flight, and the requests waiting on it. */
type NeonFlight = {
  result: Promise<Record<string, unknown>>;
  /** The requests given its message: the one that started it and each that joined it. */
  waiters: number;
  /** Of those, the requests that had closed before it came. */
  lost: number;
  /** The paid call's number, once it returned. */
  n?: number;
};

/** What the transport needs of the batch payer. */
export type BatchLike = Pick<BatchSeller, 'post' | 'refund'> & {
  /** Renews the call's own spend hold while its stream still sends. */
  renew?: () => Promise<void>;
  transmitted: boolean;
  signed?: SignedDeposit;
  /** The seller's ceiling for the request, where its 402 named one that fits. */
  ceilingAtomic?: bigint;
  /** The voucher the call signed (see {@link BatchSeller.voucher}). */
  voucher?: { channelId: string; maxClaimableAtomic: bigint };
};

export type NeonTransportOptions = {
  dataDir: string;
  ctx: CommandContext;
  provider: WalletProvider;
  authorizer: SpendAuthorizer;
  /** Chain reads the batch scheme's channel checks need. */
  readContract?: ChainRead;
  /** The chain's latest block, whose time decides whether a deposit authorization expired. */
  readLatestBlock?: LatestBlockRead;
  /** The batch-settlement payer for a seller's saved terms. A test replaces it. */
  batch?: (terms: NeonTerms, admit: (amountAtomic: bigint) => Promise<bigint | void>) => BatchLike;
  /** The lookup of the row a side request is priced by (production: the classifier's row). */
  sideTerms?: () => Promise<NeonTerms>;
  /** Whether a job's runner is alive. Production reads the job store's runner lock. */
  liveJob?: (jobId: string) => Promise<boolean>;
  /** The bound on the channel refund at a run's end. Production gives it a few seconds. */
  closeSignal?: () => AbortSignal;
  /** The network seam of the payer. Production leaves it unset. */
  fetchImpl?: typeof fetch;
  /** Where a provider request may go, and how it connects (test seams). */
  destination?: PinnedFetchOptions['destination'];
  pinnedTransport?: PinnedFetchOptions['transport'];
  now?: () => number;
  /** What the job's channel holds unspent (test seam). Production reads the channel's record. */
  unspent?: (terms: NeonTerms) => Promise<bigint>;
};

/**
 * A SIDE REQUEST, as the worker's normalizer shapes it: no tools and no stream, such as the
 * auto-mode classifier's two requests (`model-messages.ts`). A worker's own turn offers tools.
 */
export function isSideRequest(messages: Record<string, unknown>, streamed = false): boolean {
  return messages.tools === undefined && !streamed;
}

/** Whether the job's payment channel pays a row of the same seller: what the channel is keyed by. */
export function sameChannel(own: NeonTerms, other: NeonTerms): boolean {
  return (
    other.wire === own.wire &&
    other.scheme === own.scheme &&
    other.network === own.network &&
    other.asset.toLowerCase() === own.asset.toLowerCase() &&
    other.payTo.toLowerCase() === own.payTo.toLowerCase() &&
    other.url === own.url
  );
}

/** The saved terms of a job, as its door read them from the provider row. */
export function termsOfJob(job: Pick<ModelJob, 'decision'>): NeonTerms | null {
  const parsed = neonTermsSchema.safeParse(job.decision.neonTerms);
  return parsed.success ? parsed.data : null;
}
const effortOfJob = (job: Pick<ModelJob, 'decision'>): NeonEffort =>
  (NEON_EFFORTS as readonly unknown[]).includes(job.decision.neonEffort)
    ? (job.decision.neonEffort as NeonEffort)
    : NEON_DEFAULT_EFFORT;

/**
 * THE NEON WORKER'S TRANSPORT: what `ModelTransport` is to the DeepSeek worker, for the seller a
 * provider row names. Each model call is one voucher on a batch-settlement channel, signed by the
 * person's own wallet for the row's payee, so the call meets the per-call limit, the daily budget
 * and the job's own ceiling before anything is signed. There is no Tenjin proxy and no routing
 * fee. The terms of the seller are the job's saved terms: this class names no seller.
 *
 * A CALL IS NEVER TRIED AGAIN UNLESS IT IS PROVEN UNPAID. A call that failed before any voucher
 * was signed is marked `uncharged` and the bridge may send it again, as for any request that cost
 * nothing. Once a voucher has left the process the seller may settle it whatever it answers, so
 * the amount stays counted against the job, the call is never marked uncharged and the job ends.
 */
export class NeonTransport {
  /** The jobs this run's calls touched, whose wall time the run adds when it ends. */
  private touched = new Set<string>();
  /** The calls in flight, by their request: a request the same as one in flight joins it. */
  private flights = new Map<string, NeonFlight>();
  /** Each message handed to a request, by the call it came from (`undelivered`). */
  private handedFrom = new WeakMap<object, NeonFlight>();
  /** The number of the paid call each returned message came from. */
  private numbered = new WeakMap<object, number>();
  /** The last paid reply's raw text, kept for the dev probe's failure summary. */
  lastRaw = '';
  /**
   * What the dev probe prints of each paid call, in order (a call that funds the channel first,
   * then its turn): what its deposit put into the channel (0 for a voucher only), and how many
   * requests signed a payment (2 after a corrective 402). The probe empties it before each body.
   */
  paidCalls: { n: number; depositedAtomic: bigint; signedSends: number }[] = [];
  private refunds: NeonRefunds;
  private store: ModelJobStore | undefined;
  constructor(private options: NeonTransportOptions) {
    this.refunds = new NeonRefunds({
      dataDir: options.dataDir,
      payer: (terms, salt) =>
        this.batchPayer(
          terms,
          async () => refusedDeposit(),
          undefined,
          undefined,
          salt ? { salt: salt as Hex } : undefined,
        ),
      live:
        options.liveJob ??
        ((jobId) => (this.store ??= new ModelJobStore(options.dataDir)).runnerLive(jobId)),
      ...(options.now ? { now: options.now } : {}),
    });
  }
  /** A Neon job has no router: the marker its settings and its jobs carry in its place. */
  get origin() {
    return NEON_ROUTER_ORIGIN;
  }
  private now() {
    return (this.options.now ?? Date.now)();
  }

  async withInferenceRun<T>(
    runId: string,
    signal: AbortSignal,
    run: (transport: NeonTransport) => Promise<T>,
    mark?: (name: 'workerReturned' | 'refundClosed') => void,
  ): Promise<T> {
    signal.throwIfAborted();
    const from = this.now();
    try {
      return await run(this);
    } finally {
      mark?.('workerReturned');
      const ms = this.now() - from;
      for (const id of this.touched)
        await this.update(id, (record) => ({ ...record, wallMs: record.wallMs + ms })).catch(
          () => undefined,
        );
      const ended = [...this.touched];
      this.touched = new Set();
      // THE JOB'S END: what the channel still holds comes back to the wallet now, so nothing
      // waits at the seller between jobs. A refund that fails stays on record for `tenjin refund`.
      await this.refunds
        .settle(ended, (this.options.closeSignal ?? (() => AbortSignal.timeout(NEON_CLOSE_MS)))())
        .catch(() => undefined);
      mark?.('refundClosed');
    }
  }
  async recoverInferenceRefunds(_signal: AbortSignal): Promise<void> {}
  /** Calls are settled or kept `unknown` in the record; `tenjin payments` reconciles them. */
  async reconcile(_job: ModelJob, _signal: AbortSignal): Promise<void> {}
  async requireResumeBudget(job: ModelJob): Promise<void> {
    if (!(await readNeonRecord(this.options.dataDir, job.id)))
      throw new Error('Original Neon record is unavailable; refusing continuation');
    if (!termsOfJob(job)) throw new Error('Original Neon seller terms are unavailable');
  }
  /** The Neon worker has no paid tools: its web search is refused and its fetch has no fallback. */
  async toolCall<T>(
    _job: ModelJob,
    _tool: string,
    _ceilingAtomic: bigint,
    _run: () => Promise<{ value: T; spentAtomic: bigint; uncertain: boolean }>,
  ): Promise<T> {
    throw new ModelCallFailed('The Neon worker pays for no tools', { cause: 'budget' });
  }
  async summary(job: ModelJob) {
    const record = await readNeonRecord(this.options.dataDir, job.id);
    if (!record) return { reservedAtomic: '0', actualAtomic: '0', uncertain: [] as string[] };
    return {
      reservedAtomic: record.spentAtomic,
      actualAtomic: record.settledAtomic,
      uncertain: record.calls.filter((c) => c.settlement === 'unknown').map((c) => `call-${c.n}`),
      // A paid reply the worker did not get whole is named, so the parent sees it was paid.
      ...(record.undelivered.length > 0
        ? { undelivered: record.undelivered.map((n) => `call-${n}`) }
        : {}),
    };
  }

  private async update(jobId: string, change: (record: NeonRecord) => NeonRecord) {
    const path = neonRecordPath(this.options.dataDir, jobId);
    await modelLock(`${path}.lock`, async () => {
      const record = await readNeonRecord(this.options.dataDir, jobId);
      if (record) await writePrivate(path, JSON.stringify(change(record)));
    });
  }
  private async load(job: ModelJob): Promise<NeonRecord> {
    const { dataDir } = this.options;
    const path = neonRecordPath(dataDir, job.id);
    await mkdir(join(dataDir, 'model-jobs'), { recursive: true, mode: 0o700 });
    return modelLock(`${path}.lock`, async () => {
      const kept = await readNeonRecordForWrite(dataDir, job.id);
      if (kept) return kept;
      const fresh = freshNeonRecord(job.id, this.now());
      await writePrivate(path, JSON.stringify(fresh));
      return fresh;
    });
  }

  /**
   * One model call of the job's worker: `messages` is the worker's own Messages body, already
   * normalized by `workerMessages`. Returns the Anthropic message its child reads. `stream` is
   * given the child's events of the reply as they arrive (see `readChatStream`); the worker passes
   * it only for a request that asked for a stream, and none for the classifier's requests.
   *
   * ONE PAID CALL FOR ONE REQUEST. A request the same as one in flight for the job (Claude Code
   * sends the same body again when its own wait for the reply's first byte runs out, and again,
   * with a stream or without one, when a streamed reply gives it nothing but pings for too long,
   * see `CLAUDE_WORKER_STREAM_IDLE_MS`) joins that call and is answered with its message, never
   * sent and paid a second time. Whether the child asked for a stream does not keep two requests
   * apart: the seller's call is streamed either way, and a request without a stream is answered
   * with the whole message. Only which model answers does (`isSideRequest`). Only the request
   * that started the call is given its events. A call that fails after events left is marked
   * `relayed`, so it is never tried again.
   */
  async messages(
    job: ModelJob,
    messages: Record<string, unknown>,
    signal: AbortSignal,
    beforeSend?: () => Promise<void>,
    _observe?: unknown,
    stream?: (event: StreamEvent) => void,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    this.touched.add(job.id);
    const streamed = stream !== undefined;
    const side = isSideRequest(messages, streamed);
    const key = canonicalHash({ job: job.id, side, messages });
    let flight = this.flights.get(key);
    if (flight) flight.waiters++;
    else {
      const seen = { relayed: false };
      const relay =
        stream &&
        ((event: StreamEvent) => {
          // A display event reaches no worker: it does not make the call relayed.
          if (!isDisplayEvent(event)) seen.relayed = true;
          stream(event);
        });
      const started: NeonFlight = { waiters: 1, lost: 0 } as NeonFlight;
      // Settled, the call is no longer joined, before any request is answered: the same request
      // after it is a new call.
      const settle = () => {
        if (this.flights.get(key) === started) this.flights.delete(key);
      };
      started.result = inOrder(job.id, () =>
        this.send(job, messages, signal, beforeSend, streamed, {}, relay),
      ).then(
        (message) => {
          settle();
          started.n = this.numbered.get(message);
          return message;
        },
        (error: unknown) => {
          settle();
          if (seen.relayed && error instanceof ModelCallFailed) error.detail.relayed = true;
          throw error;
        },
      );
      this.flights.set(key, started);
      flight = started;
    }
    const message = structuredClone(await flight.result);
    this.handedFrom.set(message, flight);
    return message;
  }

  /**
   * A PAID REPLY THE WORKER'S CHILD DID NOT GET WHOLE: the bridge's request for it had closed
   * before the reply ended (`model-worker.ts`), so the reply was not written. The call stays paid,
   * and its record and the parent's `spend` say so. A call that another request got whole (the
   * child asked the same again and joined it, see `messages`) is not marked.
   */
  async undelivered(job: ModelJob, message: Record<string, unknown>): Promise<void> {
    const flight = this.handedFrom.get(message);
    if (!flight || flight.n === undefined) return;
    flight.lost++;
    if (flight.lost < flight.waiters) return;
    const n = flight.n;
    await this.update(job.id, (record) => ({
      ...record,
      undelivered: [...new Set([...record.undelivered, n])].slice(-CALLS_KEPT),
    })).catch(() => undefined);
    await this.note(
      job,
      `call ${n}: its reply was paid, and the worker's request for it had closed before the reply ended, so the worker did not get it whole.`,
    );
  }

  /**
   * THE SMALL CALL THAT FUNDS THE CHANNEL BEFORE A LONG TURN, and whether its deposit landed. On a
   * channel that still holds a little, the call asks for enough output that its ceiling passes
   * what the channel holds, so it carries a top-up: its charge is still only its usage. It is
   * counted and recorded as its own call, and its reply is never passed on. An abort, or the
   * worker's own check refusing it before it is sent, ends the turn: any other failure leaves the
   * turn to carry its own deposit, inside the window.
   */
  private async fundFirst(
    job: ModelJob,
    signal: AbortSignal,
    unspent: bigint,
    priced: NeonTerms,
    wantAtomic: bigint,
    beforeSend: (() => Promise<void>) | undefined,
  ): Promise<boolean> {
    const perMillion = BigInt(priced.outputAtomicPerMillion);
    const past = perMillion > 0n ? Number((unspent * 1_000_000n) / perMillion) + 1 : 0;
    const tokens = unspent > 0n && past > NEON_FUNDING_TOKENS ? past : NEON_FUNDING_TOKENS;
    if (tokens > NEON_MODEL_MAX_TOKENS) return false;
    const before = (await readNeonRecord(this.options.dataDir, job.id))?.calls.length ?? 0;
    const ask = {
      max_tokens: tokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: NEON_FUNDING_PROMPT }] }],
    };
    // The worker's own check runs again right before this call is sent: what it refuses is not
    // a failure of the call, so no turn follows.
    let refused = false;
    const check =
      beforeSend &&
      (async () => {
        try {
          await beforeSend();
        } catch (error) {
          refused = true;
          throw error;
        }
      });
    try {
      // The deposit also holds this call's own ceiling, so the long turn keeps the whole channel.
      const own = neonPeakQuoteAtomic(priced, Buffer.byteLength(JSON.stringify(ask)) + 256, tokens);
      await this.send(job, ask, signal, check, true, { funding: wantAtomic + own });
    } catch (error) {
      if (signal.aborted || refused) throw error;
      return false;
    }
    const call = (await readNeonRecord(this.options.dataDir, job.id))?.calls.at(-1);
    return call !== undefined && call.n > before && call.depositRead?.outcome === 'landed';
  }

  /** What the job's channel holds unspent, by its own record; 0 for a channel not yet funded. */
  private async unspent(terms: NeonTerms): Promise<bigint> {
    if (this.options.unspent) return this.options.unspent(terms);
    const entry = (await this.refunds.entries()).find(
      (candidate) => candidate.key === channelKey(terms) && !candidate.retired,
    );
    if (!entry?.channel) return 0n;
    // A saved config needs no seller answer: the payer it names is the wallet that paid.
    const { id } = await channelConfigOf(entry.terms, entry.channel, {
      signer: { address: entry.channel.payer },
    } as unknown as WithdrawDeps);
    const kept = await new FileClientChannelStorage({
      directory: join(
        channelDirectory(this.options.dataDir, terms),
        entry.channel.payer.toLowerCase(),
      ),
    }).get(id.toLowerCase());
    return kept
      ? unspentInChannel({ currentBalance: kept.balance ?? '0', clientContext: kept })
      : 0n;
  }

  /** Whether any of these jobs sent a voucher whose charge was never settled. */
  private async leftUnsettled(jobIds: readonly string[]): Promise<boolean> {
    for (const id of jobIds) {
      const record = await readNeonRecord(this.options.dataDir, id);
      if (record?.calls.some((call) => call.settlement === 'unknown')) return true;
    }
    return false;
  }

  /** What a call that did not fit needed, measured from its real request. */
  private async keepNeed(job: ModelJob, needAtomic: bigint) {
    const path = neonRecordPath(this.options.dataDir, job.id);
    await this.load(job);
    await modelLock(`${path}.lock`, async () => {
      const record = await readNeonRecord(this.options.dataDir, job.id);
      if (record)
        await writePrivate(path, JSON.stringify({ ...record, needAtomic: needAtomic.toString() }));
    });
  }

  private async send(
    job: ModelJob,
    messages: Record<string, unknown>,
    signal: AbortSignal,
    beforeSend?: () => Promise<void>,
    streamed = false,
    /** A call that funds the channel before a long turn, or the long turn after one. */
    plan: { funding?: bigint; afterFunding?: 'landed' | 'not_landed' } = {},
    /** The child's events of the reply as they arrive; never for a call that funds the channel. */
    relay?: (event: StreamEvent) => void,
  ): Promise<Record<string, unknown>> {
    const { dataDir, ctx } = this.options;
    const nothingSigned = (
      message: string,
      detail: ConstructorParameters<typeof ModelCallFailed>[1],
    ) => new ModelCallFailed(message, { ...detail, uncharged: true });
    await beforeSend?.();
    signal.throwIfAborted();
    const terms = termsOfJob(job);
    if (!terms) throw nothingSigned('The job has no seller terms', { cause: 'failed' });
    const current = await modelSettings(dataDir, job.root, 'neon');
    if (!current) throw nothingSigned('Neon is not available here', { cause: 'budget' });
    const record = await this.load(job);
    // THE ROOM OF ONE TURN, by the one rule the handoff asks about before a worker starts (see
    // neon-room.ts): the lesser of the job's budget and the per-call limit or day's budget, which
    // the job's unused approval lifts. The output cap is stepped down to fit it, never refused
    // above the floor.
    const settings = await resolveContextSettings(ctx);
    const limits = await neonLimits(ctx, this.options.now);
    const jobLeft =
      (current.maxJobAtomic < BigInt(job.capAtomic)
        ? current.maxJobAtomic
        : BigInt(job.capAtomic)) +
      BigInt(record.grantedAtomic) -
      BigInt(record.spentAtomic);
    const approvedLeft = BigInt(record.grantedAtomic) - BigInt(record.approvedSpentAtomic);
    const { room, approved: needsApproval } = neonRoom(limits, {
      jobLeftAtomic: jobLeft,
      approvedLeftAtomic: approvedLeft,
    });
    const asked =
      typeof messages.max_tokens === 'number' && Number.isInteger(messages.max_tokens)
        ? messages.max_tokens
        : NEON_TURN_MAX_TOKENS;
    const carry: ThoughtCarry = record.signatures;
    // A SIDE REQUEST (the auto-mode classifier's) goes to the cheaper model of its own row where the
    // job's channel can pay it; every other request, and a side request with no such row, goes to
    // the job's own model. `priced` is the terms of the model the request really goes to: the
    // channel, the refund and the deposit stay the job's own (same seller, same channel).
    const side = isSideRequest(messages, streamed) ? await this.sideTerms(job, terms) : null;
    const priced = side ?? terms;
    const effort = side ? NEON_CLASSIFIER_EFFORT : effortOfJob(job);
    // The body's size is the input estimate's basis; the output cap is stepped down to fit.
    const probe = JSON.stringify(chatBody(messages, carry, 1, priced.model, effort));
    const bytes = Buffer.byteLength(probe);
    // A LONG TURN IS PAID FROM THE CHANNEL, NEVER BY ITS OWN DEPOSIT. The seller takes a deposit
    // only inside its payment window and settles a streamed reply only after it ends, so a turn
    // that carries a deposit is held to the window's limit. A longer turn goes as a voucher only,
    // up to the model's own limit: at once where the channel already holds its ceiling, and
    // otherwise after a small call that carries the deposit and shows it landed. That small call
    // costs about 600 to 900 atomic units and 7 to 12 s in live runs, once for each channel that
    // cannot pay the turn. A turn at or under the window's limit carries its own deposit, as any
    // call does, so it gets no extra call.
    let limit = plan.funding !== undefined ? NEON_MODEL_MAX_TOKENS : NEON_WINDOW_MAX_TOKENS;
    let fitRoom = room;
    if (!side && plan.funding === undefined && plan.afterFunding !== 'not_landed') {
      const wide = fittingNeonTokens(priced, bytes, asked, room, NEON_TURN_MAX_TOKENS);
      if (wide !== null && wide > NEON_WINDOW_MAX_TOKENS) {
        const unspent = await this.unspent(terms).catch(() => 0n);
        const held = unspent < room ? unspent : room;
        const fromChannel = fittingNeonTokens(priced, bytes, asked, held, NEON_TURN_MAX_TOKENS);
        if (
          fromChannel !== null &&
          fromChannel > NEON_WINDOW_MAX_TOKENS &&
          (fromChannel === wide || plan.afterFunding === 'landed')
        ) {
          // Its estimate fits what the channel holds, so no deposit can be asked of it.
          limit = NEON_TURN_MAX_TOKENS;
          fitRoom = held;
        } else if (plan.afterFunding === undefined) {
          // The deposit is sized to the long turn: its estimate, less what the channel holds.
          const want = neonPeakQuoteAtomic(priced, bytes, wide) - unspent;
          const funded = await this.fundFirst(job, signal, unspent, priced, want, beforeSend);
          // THE TURN AFTER THE SMALL CALL IS A NEW SEND: the small call took seconds, so the
          // worker's own check (its permission mode, its workspace, a cancel) runs again before
          // it. What it refuses then ends the turn with nothing sent or signed for it, in words
          // that say where the small call's money is.
          const recheck =
            beforeSend &&
            (async () => {
              try {
                await beforeSend();
              } catch (error) {
                if (signal.aborted) throw error;
                const why = error instanceof Error ? error.message : String(error);
                await this.note(
                  job,
                  `the turn after the call that funded the channel was not sent: the worker's own check refused it (${why.slice(0, 300)}).`,
                ).catch(() => undefined);
                throw new ModelCallFailed(neonCheckRefused(why), {
                  cause: 'failed',
                  code: 'check_refused',
                });
              }
            });
          return this.send(
            job,
            messages,
            signal,
            recheck,
            streamed,
            { afterFunding: funded ? 'landed' : 'not_landed' },
            relay,
          );
        }
      }
    }
    const maxTokens = fittingNeonTokens(priced, bytes, asked, fitRoom, limit);
    if (maxTokens === null || room <= 0n) {
      // The real request is known now: what it needs is kept, so the next try is asked about at
      // that amount and not at an estimate.
      await this.keepNeed(
        job,
        neonPeakQuoteAtomic(priced, Buffer.byteLength(probe), NEON_TURN_FLOOR_TOKENS),
      ).catch(() => undefined);
      throw nothingSigned('The job ceiling has no room for another Neon call', { cause: 'budget' });
    }
    const chat = chatBody(messages, carry, maxTokens, priced.model, effort);
    const body = JSON.stringify(chat);
    const n = record.calls.length + 1;
    if (plan.funding !== undefined)
      await this.note(
        job,
        `call ${n}: sent first to fund the channel, so the long turn after it is paid from the channel and not by its own deposit. Its reply is not passed on.`,
      ).catch(() => undefined);
    if (plan.afterFunding === 'not_landed')
      await this.note(
        job,
        `call ${n}: the call sent to fund the channel did not show its deposit landed, so this turn asks for at most ${NEON_WINDOW_MAX_TOKENS.toLocaleString('en-US')} tokens and carries its own deposit.`,
      ).catch(() => undefined);
    const started = this.now();
    // BEFORE ANY REQUEST: the call as the price rule sizes it, met against the allowlist. The
    // seller's exact ceiling is known only from the 402 of this very request (a payment is
    // accepted only for the price of the body that carries it), so the request is sent to be
    // quoted, and nothing is signed until the limits have passed that ceiling. What is known
    // here is refused here, with nothing sent.
    const pre = await admitPlan(
      [
        {
          amountAtomic: neonPeakQuoteAtomic(priced, Buffer.byteLength(body), maxTokens),
          creator: neonHost(terms),
        },
      ],
      { dataDir, policy: settings.policy, ...(this.options.now ? { now: this.options.now } : {}) },
    );
    if ('refused' in pre) throw nothingSigned(pre.refused.message, { cause: 'budget' });
    // The channel is on record before any money moves, with the terms this job was paid under.
    // A channel an earlier call left a voucher unsettled on (this build retires it at the failure;
    // a record an older build left is found here) is never deposited into again.
    const active = (await this.refunds.entries()).find(
      (entry) => entry.key === channelKey(terms) && !entry.retired,
    );
    // A record an older build left: nothing says when its authorization lapses, so it is held an hour.
    if (active && (await this.leftUnsettled(active.jobIds.slice(-50))))
      await this.refunds.retire(terms, active.salt, this.now() + 3_600_000);
    const { salt } = await this.refunds.open(job.id, terms);
    // A deposit meets the person's limits like any payment, and is sized to what they admit.
    const batch = this.batchPayer(
      terms,
      depositAdmitter({
        dataDir,
        policy: needsApproval
          ? { ...settings.policy, maxAutoSpendAtomic: room, sessionBudgetAtomic: null }
          : settings.policy,
        creator: neonHost(terms),
        ...(this.options.now ? { now: this.options.now } : {}),
      }),
      canonicalHash({ job: job.id, n, body }),
      approvedLeft > 0n
        ? {
            leftAtomic: approvedLeft,
            consume: (amount) =>
              editApproval(dataDir, job.id, (left) => (amount <= left ? amount : null)),
            restore: async (amount) => {
              await editApproval(dataDir, job.id, () => -amount);
            },
          }
        : undefined,
      {
        ...(salt ? { salt: salt as Hex } : {}),
        onChannel: (channel) => this.refunds.saveChannel(terms, salt, channel),
        onDeposit: (validBeforeMs) => this.refunds.holdDeposit(terms, salt, validBeforeMs),
      },
    );
    // NO LIMIT ON THE WHOLE CALL, ONE ON SILENCE: the call is ended only when no byte has come
    // for NEON_STREAM_IDLE_MS, before the reply starts or between two of its chunks.
    const idle = new AbortController();
    let quiet: ReturnType<typeof setTimeout> | undefined;
    // When the seller's last byte came, for the record of a stream that did not complete.
    let lastByte: number | undefined;
    const touch = () => {
      // The spend hold lives as long as the call: each byte renews it (at most once a minute).
      void batch.renew?.().catch(() => undefined);
      clearTimeout(quiet);
      quiet = setTimeout(
        () => idle.abort(new Error(`No byte came for ${NEON_STREAM_IDLE_MS / 1000} s`)),
        NEON_STREAM_IDLE_MS,
      );
      quiet.unref?.();
    };
    touch();
    let answer;
    try {
      answer = await batch.post(
        body,
        AbortSignal.any([signal, idle.signal]),
        room,
        async (response) => {
          const byte = () => {
            lastByte = this.now();
            touch();
          };
          byte();
          const reply = await readChatStream(response.body, {
            onActivity: byte,
            idle: idle.signal,
            // A side request's reply and a funding call's are never the child's turn.
            ...(relay && !side && plan.funding === undefined ? { relay } : {}),
          });
          const metered = neonMeteredAtomic(reply, priced);
          return {
            text: JSON.stringify(reply),
            ...(metered !== null ? { costAtomic: metered } : {}),
          };
        },
        plan.funding,
      );
    } catch (error) {
      clearTimeout(quiet);
      // What a cut stream had written is kept beside the job, for the person: never the answer.
      let kept: string | undefined;
      if (error instanceof NeonStreamCut) {
        if (error.partial) {
          const path = join(dataDir, neonPartialFile(job.id, n));
          if (
            await writePrivate(path, error.partial).then(
              () => true,
              () => false,
            )
          )
            kept = path;
        }
        await this.note(
          job,
          `call ${n}: ${error.message}${error.ray ? ` (cf-ray ${error.ray})` : ''}`,
        ).catch(() => undefined);
      }
      throw await this.failedCall(
        job,
        n,
        started,
        maxTokens,
        error,
        batch.transmitted,
        room,
        signal,
        salt,
        batch.signed,
        priced,
        idle.signal.aborted || (error instanceof NeonStreamCut && error.timedOut),
        {
          // THE SELLER'S OWN CEILING, which the voucher was signed for: never the room, which
          // only bounds what the seller may quote.
          ...(batch.ceilingAtomic !== undefined ? { ceilingAtomic: batch.ceilingAtomic } : {}),
          ...(batch.voucher ? { voucher: batch.voucher } : {}),
          ...(error instanceof NeonStreamCut
            ? {
                cut: {
                  end: error.end,
                  partialBytes: Buffer.byteLength(error.partial),
                  ...(lastByte !== undefined ? { lastByteMs: lastByte - started } : {}),
                },
                cutText: error.message,
                ...(kept ? { partialPath: kept } : {}),
              }
            : {}),
        },
      );
    }
    clearTimeout(quiet);
    if (answer.status < 200 || answer.status >= 300) {
      // What the seller said, in a few words, so a failed call is never a mystery again.
      const said = answer.text.replace(/\s+/g, ' ').slice(0, 200);
      await this.note(
        job,
        `call ${n}: the seller answered ${answer.status}${answer.ray ? ` (cf-ray ${answer.ray})` : ''}: ${said}`,
      );
    }
    if (answer.status < 200 || answer.status >= 300) {
      const failed = await this.failedCall(
        job,
        n,
        started,
        maxTokens,
        new CliError('PAYMENT_FAILED', `The seller answered ${answer.status}`, {
          details: { status: answer.status },
        }),
        true,
        answer.ceilingAtomic ?? room,
        signal,
        salt,
        batch.signed,
        priced,
        // The edge's and the gateway's time limits: the seller answered, but the model did not.
        TIMEOUT_STATUSES.has(answer.status),
        batch.voucher ? { voucher: batch.voucher } : {},
      );
      // THE SELLER REFUSED THE VOUCHER (a 402 to a paid request with no deposit) and served
      // nothing. It is kept as any call whose payment left without a charge: counted at its
      // ceiling, its channel retired. Only what the caller is told names the refusal.
      if (answer.voucherRefused && failed instanceof ModelCallFailed)
        throw new ModelCallFailed(NEON_VOUCHER_REFUSED, {
          ...failed.detail,
          status: 402,
          code: 'voucher_refused',
        });
      throw failed;
    }
    // The real charge where the seller said it; else the ceiling, which it may not exceed.
    const quoted = answer.costAtomic ?? answer.ceilingAtomic ?? 0n;
    this.lastRaw = answer.text;
    this.paidCalls.push({
      n,
      depositedAtomic: answer.depositedAtomic,
      signedSends: answer.signedSends,
    });
    let unreadable: NeonReplyInvalid | undefined;
    let usage: NeonUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    let reply: unknown;
    try {
      reply = replyOfBody(answer.text);
      usage = chatUsage(reply, priced.usage);
    } catch (error) {
      if (!(error instanceof NeonReplyInvalid)) throw error;
      unreadable = error;
    }
    // THE REPLY OUTLASTED THE SELLER'S PAYMENT WINDOW: the seller served it and could not take
    // the deposit that was to pay for it. A worker that asked for a stream has already read it as
    // it arrived (`relay`), and its turn now ends in an error: its text is kept beside the job,
    // the channel is retired, and the job ends saying so plainly. The call is
    // not charged where the chain proves the deposit unused and nothing else could pay it.
    // Otherwise the voucher can still be claimed from money that was already in the channel, so
    // the call stays counted until the spend window rolls: its paid row carries no
    // authorization, because reconcile reads an unused authorization as proof that nothing was
    // charged.
    if (answer.deposit === 'expired') {
      const ceiling = answer.ceilingAtomic ?? room;
      const content = (reply as { choices?: { message?: { content?: unknown } }[] } | undefined)
        ?.choices?.[0]?.message?.content;
      const file = neonPartialFile(job.id, n);
      const path = join(dataDir, file);
      await writePrivate(path, typeof content === 'string' ? content : answer.text).catch(
        () => undefined,
      );
      await this.refunds
        .retire(terms, salt, batch.signed ? Number(batch.signed.validBefore) * 1000 : undefined)
        .catch(() => undefined);
      await this.ledger(job, priced, n, ceiling, answer.notCharged ? 'not_charged' : 'unknown');
      await this.record(
        job,
        {
          n,
          at: started,
          ...usage,
          maxTokens,
          bytes: Buffer.byteLength(body),
          model: priced.model,
          quotedAtomic: ceiling.toString(),
          settledAtomic: answer.notCharged ? '0' : null,
          settlement: answer.notCharged ? 'settled' : 'unknown',
          ...(answer.notCharged ? { notCharged: true as const } : {}),
          ...(answer.signedSends > 1 ? { corrected: true as const } : {}),
          ...(answer.depositRead ? { depositRead: answer.depositRead } : {}),
          ok: false,
          ms: this.now() - started,
        },
        carry,
      );
      const read = relay !== undefined;
      await this.note(
        job,
        `call ${n}: the reply ended after the payment window closed and ${read ? 'the worker read it as it arrived' : 'was not passed on'}. Its text is in ${file}.`,
      ).catch(() => undefined);
      // The note names the file inside the data folder, where the record itself is kept, so it
      // stays inside the note limit whatever the path. The parent's text names the full path.
      throw new ModelCallFailed(neonPaymentNotTaken(path, read), {
        cause: 'failed',
        code: 'payment_not_taken',
      });
    }
    // A seller that names the real charge is settled at it; else the call is at its ceiling.
    const settled = answer.costAtomic !== undefined;
    // A streamed call whose deposit no read could prove: left to reconcile, by its authorization.
    const pending =
      answer.deposit === 'unknown' && batch.signed?.onlyThroughDeposit ? batch.signed : undefined;
    // A seller that named no charge leaves its voucher unsettled: the channel is retired.
    if (!settled)
      await this.refunds
        .retire(terms, salt, batch.signed ? Number(batch.signed.validBefore) * 1000 : undefined)
        .catch(() => undefined);
    if (process.env[NEON_CAPTURE_ENV] === '1')
      await this.capture(job, n, capturedRequest(chat), answer.text).catch(() => undefined);
    // The funded channel's own config is kept, so a withdrawal never has to ask the seller.
    if (answer.channel)
      await this.refunds.saveChannel(terms, salt, answer.channel).catch(() => undefined);
    await this.ledger(job, priced, n, quoted, settled ? 'settled' : 'unknown', {
      ...(answer.metered ? { metered: answer.metered } : {}),
      ...(pending ? { authorization: pending } : {}),
    });
    const call: NeonCall = {
      n,
      at: started,
      ...usage,
      ...inputSplit(chat as unknown as Record<string, unknown>, usage.inputTokens),
      maxTokens,
      bytes: Buffer.byteLength(body),
      model: priced.model,
      quotedAtomic: (answer.ceilingAtomic ?? quoted).toString(),
      settledAtomic: settled ? quoted.toString() : null,
      settlement: settled ? 'settled' : 'unknown',
      ...(answer.metered ? { metered: true as const } : {}),
      ...(answer.ray ? { ray: answer.ray.slice(0, 100) } : {}),
      ...(answer.signedSends > 1 ? { corrected: true as const } : {}),
      ...(answer.depositRead ? { depositRead: answer.depositRead } : {}),
      ...(pending ? { resolvesAt: Number(pending.validBefore) * 1000 } : {}),
      ok: true,
      ms: this.now() - started,
    };
    let message: Record<string, unknown>;
    try {
      if (unreadable) throw unreadable;
      message = messageOf(reply, carry, priced.usage);
    } catch (error) {
      if (error instanceof NeonNoText) {
        // CHARGED, AND NO TEXT: the turn spent its cap on thought. The call is recorded with its
        // settled charge, counts in the daily budget, and is never sent again.
        await this.record(job, { ...call, ok: false }, carry);
        throw new ModelWorkerStopped({ kind: 'provider_limit', reason: 'output_limit' });
      }
      if (!(error instanceof NeonReplyInvalid)) throw error;
      await this.record(job, { ...call, ok: false }, carry);
      // Paid, and the reply is unusable: never asked again.
      throw new ModelCallFailed(`The seller's reply could not be read: ${error.message}`, {
        cause: 'failed',
        status: answer.status,
      });
    }
    await this.record(job, call, carry);
    this.numbered.set(message, n);
    return message;
  }

  /**
   * OPT-IN CAPTURE (`TENJIN_NEON_CAPTURE=1` in the environment of `tenjin mcp`): the call's raw
   * response and its request beside the job's record, to see what a turn really carried. The
   * request keeps the system prompt and the tools as sizes. No payment header or signature is
   * ever in either: the body is what the seller's reply carried.
   */
  private async capture(job: ModelJob, n: number, shown: Record<string, unknown>, raw: string) {
    const folder = join(this.options.dataDir, 'model-jobs', `${job.id}.neon-raw`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writePrivate(join(folder, `call-${n}.request.json`), JSON.stringify(shown, null, 1));
    await writePrivate(join(folder, `call-${n}.response.json`), raw);
  }

  /** The batch-settlement payer for one seller's saved terms, made at the call. */
  private batchPayer(
    terms: NeonTerms,
    admit: (amountAtomic: bigint) => Promise<bigint | void>,
    requestKey = `neon:${Date.now()}`,
    approval?: PaymentApproval,
    channel?: Pick<BatchSellerOptions, 'salt' | 'onChannel' | 'onDeposit'>,
  ): BatchLike {
    if (this.options.batch) return this.options.batch(terms, admit);
    return new BatchSeller({
      dataDir: this.options.dataDir,
      terms,
      provider: this.options.provider,
      admit,
      authorizer: this.options.authorizer,
      requestKey,
      ...(approval ? { approval } : {}),
      ...channel,
      ...(this.options.readContract ? { readContract: this.options.readContract } : {}),
      ...(this.options.readLatestBlock ? { readLatestBlock: this.options.readLatestBlock } : {}),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.destination ? { destination: this.options.destination } : {}),
      ...(this.options.pinnedTransport ? { pinnedTransport: this.options.pinnedTransport } : {}),
    });
  }

  /**
   * A CALL THAT FAILED. Where nothing was sent to the seller beyond the unpaid request, it is
   * proven unpaid and may be tried again (a limit or a policy refusal ends the job as budget). A
   * live 402 that names another payee than the row's signs nothing and ends the job as budget.
   * Once a voucher reached the seller, its ceiling stays counted against the job as uncertain and
   * the call is never tried again.
   */
  private async failedCall(
    job: ModelJob,
    n: number,
    started: number,
    maxTokens: number,
    error: unknown,
    transmitted: boolean,
    atRisk: bigint,
    signal: AbortSignal,
    salt: string | undefined,
    signed?: SignedDeposit,
    /** The terms of the model the call went to, for its paid record. */
    priced?: NeonTerms,
    /** Time ran out, here or at the seller: the failure says so. */
    timedOut = false,
    more: {
      /** The seller's ceiling for the request: what is at risk, in place of `atRisk`. */
      ceilingAtomic?: bigint;
      voucher?: { channelId: string; maxClaimableAtomic: bigint };
      /** How a stream that did not complete ended, its own words, and where its text is. */
      cut?: NonNullable<NeonCall['cut']>;
      cutText?: string;
      partialPath?: string;
    } = {},
  ): Promise<unknown> {
    if (more.ceilingAtomic !== undefined) atRisk = more.ceilingAtomic;
    if (signal.aborted && !transmitted) return signal.reason ?? error;
    if (!transmitted) {
      if (error instanceof PayeeMismatch)
        return new ModelCallFailed(error.message, { cause: 'budget', uncharged: true });
      // The SDK may wrap what a deposit or a policy threw: the whole chain of causes is read.
      const chain: unknown[] = [];
      for (let e: unknown = error; e !== undefined && chain.length < 5; e = (e as Error)?.cause)
        chain.push(e);
      const refused = chain.some(
        (e) =>
          (e instanceof CliError && e.code === 'POLICY_REFUSED') ||
          e instanceof ChannelDepositRefused ||
          (e instanceof Error && /no .*(scheme|network|requirement)|policy/i.test(e.message)),
      );
      // Why, in a few words: the failure was once only "not sent", with nothing to find it by.
      const why = (chain.at(-1) instanceof Error ? (chain.at(-1) as Error).message : '')
        .replace(/\s+/g, ' ')
        .slice(0, 200);
      await this.note(job, `call ${n} not sent: ${why || 'no reason given'}`);
      return new ModelCallFailed(
        `The Neon call was not sent to its seller${why ? `: ${why}` : ''}`,
        { cause: refused ? 'budget' : 'failed', uncharged: true },
      );
    }
    // WHAT THE SELLER HOLDS, kept where a chain read can prove it: a payment that was sent and not
    // answered with a charge is never released on the seller's word, whatever status it gave. The
    // deposit authorization's nonce and expiry go to the paid record `tenjin payments reconcile`
    // reads; after the expiry it asks the token whether the authorization was used, and only an
    // authorization that never was releases this amount. Without one (the voucher spent a channel
    // that was already funded) nothing can prove it, and it stays counted until the window rolls.
    const savedTerms = termsOfJob(job);
    // A voucher left unsettled: the channel is never deposited into again.
    if (savedTerms)
      await this.refunds
        .retire(savedTerms, salt, signed ? Number(signed.validBefore) * 1000 : undefined)
        .catch(() => undefined);
    // A VOUCHER NO AUTHORIZATION CAN PROVE UNUSED keeps a row too, by the key its spend is
    // counted under, so `tenjin payments` shows it, and the channel's provable end resolves it.
    const voucher =
      !signed?.onlyThroughDeposit && more.voucher
        ? {
            channelId: more.voucher.channelId,
            maxClaimableAtomic: more.voucher.maxClaimableAtomic.toString(),
            key: neonVoucherKey(more.voucher),
          }
        : undefined;
    if (voucher && savedTerms)
      await appendPaidRecord(this.options.dataDir, {
        version: 1,
        ts: new Date(this.now()).toISOString(),
        capabilityId: 'neon-worker',
        provider: neonHost(savedTerms),
        label: `${(priced ?? savedTerms).label} worker`,
        source: 'tenjin',
        url: savedTerms.url,
        sent: recordedSent(`neon worker job ${job.id} call ${n}`),
        amountAtomic: atRisk.toString(),
        settlement: 'unknown',
        savedFiles: [],
        ...(signed ? { payer: signed.from } : {}),
        voucher,
      }).catch(() => undefined);
    if (signed?.onlyThroughDeposit && savedTerms)
      await appendPaidRecord(this.options.dataDir, {
        version: 1,
        ts: new Date(this.now()).toISOString(),
        capabilityId: 'neon-worker',
        provider: neonHost(savedTerms),
        label: `${(priced ?? savedTerms).label} worker`,
        source: 'tenjin',
        url: savedTerms.url,
        sent: recordedSent(`neon worker job ${job.id} call ${n}`),
        amountAtomic: atRisk.toString(),
        settlement: 'unknown',
        savedFiles: [],
        payer: signed.from,
        authorization: {
          from: signed.from,
          nonce: signed.nonce,
          validBefore: signed.validBefore,
          network: signed.network,
          asset: signed.asset,
        },
      });
    await this.record(
      job,
      {
        n,
        at: started,
        ...(signed?.onlyThroughDeposit ? { resolvesAt: Number(signed.validBefore) * 1000 } : {}),
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        maxTokens,
        quotedAtomic: atRisk.toString(),
        settledAtomic: null,
        settlement: 'unknown',
        ...(voucher ? { voucher } : {}),
        ...(more.cut ? { cut: more.cut } : {}),
        ok: false,
        ms: this.now() - started,
      },
      (await readNeonRecord(this.options.dataDir, job.id))?.signatures ?? {},
    ).catch(() => undefined);
    // A STREAM THE SELLER ENDED EARLY: the parent reads its own cause, not the fixed end text,
    // and where the text that arrived is kept.
    if (more.cutText !== undefined)
      return new ModelCallFailed(neonStreamCutEnd(more.cutText, more.partialPath), {
        cause: timedOut ? 'timeout' : 'failed',
        code: 'stream_cut',
      });
    return new ModelCallFailed(
      timedOut
        ? 'The Neon call ran out of time after its voucher was sent; it stays counted until its charge is read'
        : 'The Neon call failed after its voucher was sent; it stays counted until its charge is read',
      { cause: timedOut ? 'timeout' : 'failed' },
    );
  }

  /**
   * Keeps why a call was not sent, never failing the call that reports it. A line is held to the
   * record's 300 characters: a longer one made the whole record unreadable.
   */
  private async note(job: ModelJob, line: string) {
    await this.update(job.id, (record) => ({
      ...record,
      notSent: [...record.notSent, line.slice(0, 300)].slice(-5),
    })).catch(() => undefined);
  }

  /** The side-request terms kept per job: found once, at its first side request, or none. */
  private sideKept = new Map<string, Promise<NeonTerms | null>>();
  /**
   * THE TERMS OF THE MODEL A SIDE REQUEST GOES TO: the row of the classifier's model, looked up
   * once per job at its first side request, and only where the job's own channel can pay it (same
   * seller, request URL, payee, network, asset, scheme and wire). A lookup that fails, a missing
   * row or terms the channel cannot pay leave the request on the job's own model, as before, with
   * nothing said to the person: no job stops for the cheaper model.
   */
  private sideTerms(job: ModelJob, own: NeonTerms): Promise<NeonTerms | null> {
    const lookup = this.options.sideTerms;
    if (!lookup) return Promise.resolve(null);
    let kept = this.sideKept.get(job.id);
    if (!kept) {
      kept = lookup().then(
        (terms) => (sameChannel(own, terms) ? terms : null),
        () => null,
      );
      this.sideKept.set(job.id, kept);
    }
    return kept;
  }

  /** The amount a call signed, for `tenjin payments` and its reconcile. */
  private async ledger(
    job: ModelJob,
    terms: NeonTerms,
    n: number,
    amountAtomic: bigint,
    settlement: 'settled' | 'unknown' | 'not_charged',
    extra: { metered?: true; authorization?: SignedDeposit | undefined } = {},
  ) {
    const signed = extra.authorization;
    await appendPaidRecord(this.options.dataDir, {
      version: 1,
      ts: new Date(this.now()).toISOString(),
      capabilityId: 'neon-worker',
      provider: neonHost(terms),
      label: `${terms.label} worker`,
      source: 'tenjin',
      url: terms.url,
      sent: recordedSent(`neon worker job ${job.id} call ${n}`),
      amountAtomic: amountAtomic.toString(),
      settlement,
      ...(extra.metered ? { metered: extra.metered } : {}),
      savedFiles: [],
      // Reconcile asks the token about this authorization once it expires.
      ...(signed
        ? {
            payer: signed.from,
            authorization: {
              from: signed.from,
              nonce: signed.nonce,
              validBefore: signed.validBefore,
              network: signed.network,
              asset: signed.asset,
            },
          }
        : {}),
    });
  }

  private async record(job: ModelJob, call: NeonCall, carry: ThoughtCarry) {
    await this.update(job.id, (record) => {
      const spent = BigInt(record.spentAtomic) + BigInt(call.settledAtomic ?? call.quotedAtomic);
      const settled = BigInt(record.settledAtomic) + BigInt(call.settledAtomic ?? '0');
      return {
        ...record,
        // A call that went through meets what it needs: the measured need is spent.
        needAtomic: undefined,
        spentAtomic: spent.toString(),
        settledAtomic: settled.toString(),
        calls: [...record.calls, call].slice(-CALLS_KEPT),
        signatures: carry,
      };
    });
  }
}

/**
 * RESOLVES WHAT A PROVABLY FINISHED CHANNEL'S JOBS LEFT UNKNOWN. The channel is retired, so it is
 * never deposited into again; every deposit authorization signed for it is past its expiry; and
 * the chain shows its balance equal to what the seller claimed, with no withdrawal pending. The
 * seller can never claim more of it. A voucher of it lets the seller claim up to its
 * `maxClaimableAtomic` in total, which is the charged total when it was signed plus this call's
 * ceiling: where the claimed total is at or below that charged total, this call was charged
 * nothing. Its count is given back: in the spend ledger (by its key, once), in its paid row and in
 * the job's record. Where the seller claimed more, part of it may be this call's, so the call stays
 * counted at its ceiling until the day's window rolls. Returns false where the ledger could not be
 * written, so the channel's entry stays for the next pass.
 */
export async function resolveNeonVoucherCalls(
  dataDir: string,
  finished: { channelId: string; claimedAtomic: bigint; jobIds: string[] },
): Promise<boolean> {
  const channel = finished.channelId.toLowerCase();
  let written = true;
  for (const jobId of finished.jobIds) {
    const record = await readNeonRecord(dataDir, jobId).catch(() => null);
    for (const call of record?.calls ?? []) {
      const voucher = call.voucher;
      if (call.settlement !== 'unknown' || voucher?.channelId.toLowerCase() !== channel) continue;
      const began = BigInt(voucher.maxClaimableAtomic) - BigInt(call.quotedAtomic);
      if (finished.claimedAtomic > began) continue;
      if ((await releaseUnchargedExposure(dataDir, voucher.key)) === null) {
        written = false;
        continue;
      }
      await resolveVoucherRow(dataDir, voucher.key);
      const path = neonRecordPath(dataDir, jobId);
      await modelLock(`${path}.lock`, async () => {
        const current = await readNeonRecord(dataDir, jobId);
        const at = current?.calls.findIndex(
          (entry) => entry.settlement === 'unknown' && entry.voucher?.key === voucher.key,
        );
        if (!current || at === undefined || at < 0) return;
        const spent = BigInt(current.spentAtomic) - BigInt(current.calls[at]!.quotedAtomic);
        await writePrivate(
          path,
          JSON.stringify({
            ...current,
            spentAtomic: (spent > 0n ? spent : 0n).toString(),
            calls: current.calls.map((entry, i) =>
              i === at
                ? { ...entry, settlement: 'settled', settledAtomic: '0', notCharged: true }
                : entry,
            ),
          }),
        );
      }).catch(() => {
        written = false;
      });
    }
  }
  return written;
}

const refusedDeposit = () => {
  throw new CliError('POLICY_REFUSED', 'A refund deposits nothing.');
};
