import type { ChainRead, LatestBlockRead } from './routing-payer';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ROUTING_DEPOSIT_TARGET_ATOMIC } from './fee';
import { x402Client } from '@x402/core/client';
import { toClientEvmSigner } from '@x402/evm';
import {
  BatchSettlementEvmScheme,
  readChannelBalanceAndTotalClaimed,
  updateChannelFromSettle,
  type ClientChannelStorage,
} from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { wrapFetchWithPayment } from '@x402/fetch';
import { encodeAbiParameters, keccak256, parseAbi, type Hex, type TypedDataDefinition } from 'viem';
import { CliError } from '../lib/errors';
import { chainCheckedStorage } from './channel-record';
import type { NeonTerms } from './neon-terms';
import { pinnedFetch, type PinnedFetchOptions } from './pinned-fetch';
import type { SpendAuthorizer } from '../lib/wallet/spend';
import type { WalletProvider } from '../lib/wallet';

/**
 * THE NEON WORKER'S PAYER for a seller whose row names the `batch-settlement` scheme: one deposit
 * opens an escrow channel, each call signs a voucher up to its quoted ceiling, and the call is
 * charged only what it used: what a whole response names in `X-Request-Cost-Atomic`, or a
 * streamed one's usage priced by the row's rule. The seller,
 * its URL and its payee are the job's saved terms ({@link NeonTerms}), never a constant here.
 */

/** The terms a payer needs to pay and to refund one seller's channel. */
export type SellerTerms = Pick<NeonTerms, 'url' | 'payTo' | 'network' | 'asset' | 'scheme'>;

/** The live 402 named a payee other than the row's: nothing was signed. */
export class PayeeMismatch extends CliError {
  constructor(expected: string, offered: readonly string[]) {
    super(
      'REGISTRY_MISMATCH',
      'The seller asks to be paid at an address other than its provider row names. Nothing was signed.',
      { details: { expected, offered } },
    );
  }
}

/** One seller's channel key: its origin and its payee. The payer, the wallet, comes after it. */
export function channelKey(terms: Pick<NeonTerms, 'url' | 'payTo'>) {
  return createHash('sha256')
    .update(`${new URL(terms.url).origin}\n${terms.payTo.toLowerCase()}`)
    .digest('hex')
    .slice(0, 24);
}

/** Where one seller's channels are kept: by its URL and payee, then by payer. */
export function channelDirectory(dataDir: string, terms: Pick<NeonTerms, 'url' | 'payTo'>) {
  return join(dataDir, 'inference-channel', channelKey(terms));
}

export class ChannelDepositRefused extends Error {}

/** What a person approved past their per-call limit, spent once, one payment at a time. */
export type PaymentApproval = {
  leftAtomic: bigint;
  consume: (amountAtomic: bigint) => Promise<boolean>;
  restore: (amountAtomic: bigint) => Promise<void>;
};

/**
 * EVERY VOUCHER COUNTS AGAINST THE PERSON'S LIMITS, a pre-funded channel's too. A voucher spends
 * from money already in the channel, so no wallet payment shows it: without this the daily
 * budget never saw a call a funded channel paid. The call's ceiling is authorized (per-call
 * limit, daily budget, allowlist) before the voucher is signed, and what the seller charged is
 * committed after. A ceiling that was sent and never answered stays committed in full.
 */
/** How often a running call renews its own spend hold, at most. */
export const VOUCHER_RENEW_EVERY_MS = 60_000;

export class VoucherSpend {
  private reservation: string | undefined;
  private held = false;
  /** When the hold was made or last renewed, and the renewal in flight. */
  private renewedAt = 0;
  private renewing: Promise<void> = Promise.resolve();
  /**
   * What this call holds in the automatic ledger right now: its ceiling, reserved before the
   * deposit is sized. The deposit is the money that backs that ceiling, so the limits meet it
   * without this call's own hold counted against it a second time. An approved (manual) payment
   * is not in the automatic ledger and credits nothing.
   */
  heldAtomic = 0n;
  constructor(
    private authorizer: SpendAuthorizer,
    private creator: string,
    private requestKey: string,
    private approval?: PaymentApproval,
    private now: () => number = Date.now,
  ) {}
  /** The hook before a payment is created: abort it where the limits refuse it. */
  async before(ceilingAtomic: bigint): Promise<void | { abort: true; reason: string }> {
    // A corrective retry signs again under the reservation the call already holds.
    if (this.held) return;
    const ask = (mode: 'automatic' | 'manual') =>
      this.authorizer.authorize({
        mode,
        amountAtomic: ceilingAtomic,
        creator: this.creator,
        requestKey: this.requestKey,
      });
    let authorization = await ask('automatic');
    let approved = false;
    // THE TOOL PAYER'S RULE: a payment over the per-call limit or the day's budget is the
    // person's to approve, and their yes (a quote for this job) pays that one payment as an
    // approved payment: the allowlist still applies, and it is recorded in the ledger as
    // approved spend, not in the automatic budget. The approval is spent before the payment is
    // created and given back where it is still refused, so it pays once.
    if (
      authorization.decision !== 'allow' &&
      (authorization.reason === 'above_auto_spend' ||
        authorization.reason === 'session_budget_exceeded') &&
      this.approval &&
      ceilingAtomic <= this.approval.leftAtomic &&
      (await this.approval.consume(ceilingAtomic))
    ) {
      authorization = await ask('manual');
      approved = true;
      // An approved payment comes back as `confirm`: the person's yes already answered it.
      if (authorization.decision === 'confirm')
        authorization = { ...authorization, decision: 'allow' };
      if (authorization.decision !== 'allow') await this.approval.restore(ceilingAtomic);
    }
    if (authorization.decision !== 'allow')
      return { abort: true, reason: authorization.message ?? 'Over your spend limits.' };
    this.reservation = authorization.reservationId;
    this.held = true;
    this.renewedAt = this.now();
    this.heldAtomic = authorization.reservationId !== undefined && !approved ? ceilingAtomic : 0n;
  }
  /**
   * THE HOLD LIVES AS LONG AS THE CALL. A Neon call has no limit on its total time, only on
   * silence, and a reservation expires RESERVATION_TTL_MS after it was made: the stream's
   * activity renews this call's own reservation, at most once a minute, through the ledger's
   * own lock and write. A stream that sends only keep-alive bytes keeps its hold as long as the
   * idle limit keeps the call. A renewal after the settle does nothing. A crash still loses the
   * hold RESERVATION_TTL_MS after the last renewal, as any reservation is lost.
   */
  renew(): Promise<void> {
    if (!this.held || this.reservation === undefined || !this.authorizer.renew)
      return Promise.resolve();
    const now = this.now();
    if (now - this.renewedAt < VOUCHER_RENEW_EVERY_MS) return Promise.resolve();
    this.renewedAt = now;
    this.renewing = this.authorizer.renew(this.reservation).catch(() => undefined);
    return this.renewing;
  }
  /**
   * After the call: the real charge, or the ceiling where it is not known and a voucher left.
   * The reservation is replaced by that amount in ONE ledger update, so no other automatic
   * payment can take the room in between. A failed write is thrown, never swallowed: the
   * reservation then stays, and the caller counts the call as uncertain.
   */
  async settle(
    costAtomic: bigint | undefined,
    ceilingAtomic: bigint,
    transmitted: boolean,
    /** The deposit authorization's nonce, where a deposit is what makes the voucher claimable. */
    nonce?: string,
  ) {
    if (!this.held) return;
    this.held = false;
    this.heldAtomic = 0n;
    await this.renewing;
    if (!transmitted) return this.authorizer.release(this.reservation);
    const charged = costAtomic ?? ceilingAtomic;
    await this.authorizer.commit(this.reservation, charged, {
      mode: 'automatic',
      exposureAtomic: charged,
      settledAtomic: charged,
      // Keyed by the deposit authorization's nonce, so `eververb payments reconcile` can release
      // exactly this exposure once the chain shows that authorization expired unused.
      ...(nonce !== undefined ? { nonce } : {}),
    });
  }
}

/**
 * HOW MUCH OF A CHANNEL IS STILL UNSPENT: its balance less what the seller has charged, by the
 * larger of the charge this client counted and the amount the chain says was claimed. The call's
 * room bounds this, since this is what waits at the seller. The balance itself also holds what
 * was charged long ago, so a channel used for many jobs can show a balance above any limit while
 * holding nothing: bounding the balance would refuse every later deposit.
 */
export function unspentInChannel(ctx: {
  currentBalance: string;
  clientContext?: { chargedCumulativeAmount?: string; totalClaimed?: string };
}): bigint {
  const balance = BigInt(ctx.currentBalance);
  const charged = BigInt(ctx.clientContext?.chargedCumulativeAmount ?? '0');
  const claimed = BigInt(ctx.clientContext?.totalClaimed ?? '0');
  const spent = charged > claimed ? charged : claimed;
  return balance > spent ? balance - spent : 0n;
}

/**
 * THE KEY A VOUCHER-ONLY CALL'S SPEND IS COUNTED UNDER, where its charge is not known. No deposit
 * authorization can prove such a voucher unused, so `eververb payments reconcile` never releases
 * it. The channel's own end can: once a retired channel's balance is what the seller claimed, a
 * voucher that began at a charged total the seller did not pass was charged nothing.
 */
export const neonVoucherKey = (voucher: { channelId: string; maxClaimableAtomic: bigint }) =>
  `neon-voucher:${voucher.channelId.toLowerCase()}:${voucher.maxClaimableAtomic}`;

/**
 * HOW MUCH A DEPOSIT PUTS INTO THE CHANNEL: $0.25 at a time, as the routing channel tops up
 * ({@link ROUTING_DEPOSIT_TARGET_ATOMIC}), and more only where one turn needs more: the call's own
 * ceiling less what the channel holds, or the long turn a funding call pays for. It is never
 * less than the seller's own minimum, and never puts more in the channel than the call's room:
 * the person's limit for one call (or what they approved for it), stepped down by the job's
 * ceiling and the day's budget. What is left returns at the job's end. A channel that cannot hold
 * what the call needs, or a deposit over the person's limits, is refused before anything is
 * signed.
 */
export async function channelDeposit(
  ctx: {
    minimumDepositAmount: string;
    currentBalance: string;
    maxDeposit?: string;
    /** The most the channel may hold for this call: the call's room. */
    capAtomic: bigint;
    /** The seller's own least deposit (`extra.minDeposit` of its 402), where it names one. */
    sellerMinimumAtomic?: bigint;
    /** What the long turn this call funds needs put in, where the call funds one. */
    wantAtomic?: bigint;
  },
  /**
   * The person's limits meet a deposit before it is signed. It returns nothing where the whole
   * amount is admitted, or the most the limits admit where it is not, and throws where the payee
   * is refused outright.
   */
  admit: (amountAtomic: bigint) => Promise<bigint | void>,
  deposits: { sum: bigint } = { sum: 0n },
): Promise<bigint> {
  const forCall = BigInt(ctx.minimumDepositAmount);
  const seller = ctx.sellerMinimumAtomic ?? 0n;
  const needed = forCall > seller ? forCall : seller;
  const room = ctx.capAtomic - BigInt(ctx.currentBalance);
  if (room <= 0n || room < forCall)
    throw new ChannelDepositRefused(
      'The channel already holds what your limit for one call allows, and this call needs more',
    );
  if (room < needed)
    throw new ChannelDepositRefused(
      `The seller takes a deposit of at least ${dollars(seller)}, more than your limits leave for this call (${dollars(room)})`,
    );
  const want = ctx.wantAtomic ?? 0n;
  let deposit = ROUTING_DEPOSIT_TARGET_ATOMIC;
  if (needed > deposit) deposit = needed;
  if (want > deposit) deposit = want;
  if (deposit > room) deposit = room;
  if (ctx.maxDeposit !== undefined && BigInt(ctx.maxDeposit) < deposit)
    deposit = BigInt(ctx.maxDeposit);
  if (deposit < needed) throw new ChannelDepositRefused('The deposit cannot cover the call');
  // THE SMALLEST AMOUNT THE LIMITS ADMIT THAT STILL SERVES THE CALL: the deposit is the size above
  // where the limits allow it, and no larger than they allow where they do not, but never below
  // what the call itself needs. A call that cannot be served inside the limits is refused
  // here, before anything is signed, and says why.
  const admitted = await admit(deposit);
  if (admitted !== undefined && admitted < deposit) {
    if (admitted < needed)
      throw new ChannelDepositRefused(
        `Your spend limits admit a deposit of ${dollars(admitted)} at most, and this call needs a channel deposit of at least ${dollars(needed)}`,
      );
    deposit = admitted;
    // The limits see the amount that is signed, too, and must take it whole.
    const again = await admit(deposit);
    if (again !== undefined && again < deposit)
      throw new ChannelDepositRefused(
        `Your spend limits do not admit a channel deposit of ${dollars(deposit)}`,
      );
  }
  deposits.sum += deposit;
  return deposit;
}

/** The seller's own least deposit, from its 402's `extra.minDeposit` (a whole atomic amount). */
function sellerMinimum(extra: unknown): { sellerMinimumAtomic?: bigint } {
  const value = (extra as { minDeposit?: unknown } | undefined)?.minDeposit;
  return typeof value === 'string' && /^\d{1,30}$/.test(value)
    ? { sellerMinimumAtomic: BigInt(value) }
    : {};
}

/** Atomic USDC as dollars, for a refusal the person reads. */
function dollars(atomic: bigint): string {
  const cents = (Number(atomic) / 1_000_000).toFixed(4);
  return '$' + cents.replace(/0+$/, '').replace(/[.]$/, '');
}

/** One answer from the seller: the reply body, the ceiling its voucher allowed, the real charge. */
/** What a timed withdrawal needs of a funded channel, kept from the call that funded it. */
export type ChannelConfig = {
  payer: string;
  receiverAuthorizer: string;
  withdrawDelay: number;
};

/** The deposit authorization a call signed: enough to ask the token later whether it was used. */
export type SignedDeposit = {
  from: string;
  nonce: string;
  /** Unix seconds; after it the authorization can no longer be used. */
  validBefore: string;
  network: string;
  asset: string;
  /** Nothing waited in the channel, so the voucher is claimable only through this deposit. */
  onlyThroughDeposit: boolean;
};

/**
 * WHAT A CHAIN READ SHOWED OF A STREAMED CALL'S DEPOSIT: the token used its authorization
 * (`landed`), its window ended with the authorization unused (`expired`), or no read could tell
 * in the time allowed (`unknown`).
 */
export type DepositOutcome = 'landed' | 'expired' | 'unknown';

export type BatchAnswer = {
  status: number;
  text: string;
  /** The amount the 402 quoted as the most this call could cost. */
  ceilingAtomic?: bigint;
  /** What the call was charged (`X-Request-Cost-Atomic`), where the seller said. */
  costAtomic?: bigint;
  /** What a deposit put into the channel for this call, atomic. */
  depositedAtomic: bigint;
  /** The channel's own config as the seller's 402 named it, and the wallet that paid. */
  channel?: ChannelConfig;
  /**
   * The charge is the usage priced by the seller's own rule, not a figure the seller sent: a
   * streamed reply carries no `X-Request-Cost-Atomic`.
   */
  metered?: true;
  /** The edge's id of the reply (`cf-ray`), where the seller sent one: what its support finds it by. */
  ray?: string;
  /** How many requests carried a signed payment: 2 where a corrective 402 made the SDK sign again. */
  signedSends: number;
  /** A streamed call that carried a deposit, where a chain read did not show that deposit land. */
  deposit?: Exclude<DepositOutcome, 'landed'>;
  /** The chain read of a streamed call's deposit, where one was made: its outcome and its time. */
  depositRead?: { outcome: DepositOutcome; ms: number };
  /**
   * Nothing was charged, and the person's limits count nothing for the call: the chain shows its
   * deposit expired unused, the only money the voucher could be claimed from.
   */
  notCharged?: true;
  /**
   * The seller answered a call that signed a voucher only with a 402, and served nothing. It
   * still holds the voucher, which has no expiry, so the call stays counted at its ceiling.
   */
  voucherRefused?: true;
};

/** What the caller read from a streamed reply: the whole answer, and its charge where it knows it. */
export type StreamRead = { text: string; costAtomic?: bigint };

export type BatchSellerOptions = {
  dataDir: string;
  /** The seller's saved terms: where it posts, who it is paid to, in what asset. */
  terms: SellerTerms;
  provider: WalletProvider;
  /** The person's own limits meet a deposit before it is signed (see {@link channelDeposit}). */
  admit: (amountAtomic: bigint, heldAtomic?: bigint) => Promise<bigint | void>;
  /** Where each call's ceiling and real charge are counted, pre-funded channel or not. */
  authorizer?: SpendAuthorizer;
  /** Names the call, so one request in flight cannot become two. */
  requestKey?: string;
  /**
   * Keeps the funded channel's own config. It runs BEFORE the first payment of a call is created,
   * so a call that is funded and then fails still leaves what a withdrawal needs. Where it throws,
   * nothing is signed.
   */
  onChannel?: (channel: ChannelConfig) => Promise<void>;
  /** Keep the deposit's expiry before the signed authorization leaves the client. */
  onDeposit?: (validBeforeMs: number) => Promise<void>;
  /** The channel's salt, part of its identity: none is the SDK's own, and a retired channel's successor has its own. */
  salt?: Hex;
  /** What the person approved past their per-call limit, if anything is left of it. */
  approval?: PaymentApproval;
  fetchImpl?: typeof fetch;
  /**
   * Where a request may go, and how it connects (test seams). A provider request is never plain
   * `fetch`: it goes to the public address that was checked ({@link pinnedFetch}), unless a
   * `fetchImpl` stands in for the network.
   */
  destination?: PinnedFetchOptions['destination'];
  pinnedTransport?: PinnedFetchOptions['transport'];
  /** Chain reads for the scheme's channel checks. */
  readContract?: ChainRead;
  /** The chain's latest block, whose time decides whether a deposit authorization expired. */
  readLatestBlock?: LatestBlockRead;
  /** Test seams for the deposit read after a stream: the clock and the wait between reads. */
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

const AUTHORIZATION_STATE = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);
/** How long a read waits for the seller to take a deposit after its stream ended. */
const DEPOSIT_PROOF_MAX_MS = 30_000;
const DEPOSIT_PROOF_POLL_MS = 2_000;

/**
 * THE BATCH-SETTLEMENT PAYER: the SDK's own scheme with a channel store of its own for this
 * seller, and a policy that signs only an offer of the row's scheme, network, asset and payee whose
 * ceiling fits the job's room, and only deposits that keep the channel at or under the cap.
 */
export class BatchSeller {
  /** An authorization or voucher reached the seller: from here a failure is not proven unpaid. */
  transmitted = false;
  /** The deposit authorization the call signed, where it signed one. */
  signed?: SignedDeposit;
  /** The seller's ceiling for this request, from its 402: what the voucher adds to the channel. */
  ceilingAtomic?: bigint;
  /**
   * The voucher the call signed: its channel, and the most it lets the seller claim of that
   * channel in total (the SDK signs the charged total so far plus the seller's ceiling).
   */
  voucher?: { channelId: string; maxClaimableAtomic: bigint };
  /** The channel and the deposit of the last payment signed, to record a streamed call's charge. */
  private paid?: { channelId: string; depositAmount?: string };
  /**
   * Why nothing was signed, where the person's limits or the channel refused the call. The
   * payment wrapper of the SDK keeps only the text of what a payment hook throws, so the typed
   * refusal is kept here and thrown again as it was.
   */
  refusal?: Error;
  /** What the call holds in the automatic ledger now (see {@link VoucherSpend.heldAtomic}). */
  private holding: () => bigint = () => 0n;
  /** The room of the call being sent: the most its channel may hold. */
  private callRoom = 0n;
  /** What a funding call puts in for the long turn after it. */
  private callWant = 0n;
  private renewHold: () => Promise<void> = () => Promise.resolve();
  constructor(private options: BatchSellerOptions) {}

  /**
   * The fetch every request to the seller goes through. With a `signal`, every request it makes
   * is bounded by it: the SDK's refund calls `fetch` with none of its own.
   */
  private fetcher(signal?: AbortSignal): typeof fetch {
    const base =
      this.options.fetchImpl ??
      pinnedFetch({
        ...(this.options.destination ? { destination: this.options.destination } : {}),
        ...(this.options.pinnedTransport ? { transport: this.options.pinnedTransport } : {}),
      });
    if (!signal) return base;
    return ((input, init) =>
      base(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      })) as typeof fetch;
  }

  private async scheme(
    signal: AbortSignal,
    deposits: { sum: bigint; unspent?: bigint },
    /** A refund signs against the chain's balance, not a local record that may have missed a deposit. */
    forRefund = false,
  ): Promise<{
    scheme: BatchSettlementEvmScheme;
    payer: string;
    address: string;
    storage: ClientChannelStorage;
  }> {
    const signer = await this.options.provider.getSigner();
    const read = this.options.readContract;
    const clientSigner = toClientEvmSigner(
      {
        address: signer.address,
        signTypedData: (message) => {
          signal.throwIfAborted();
          return signer.signTypedData(message as unknown as TypedDataDefinition);
        },
      },
      read ? { readContract: (args) => read(args, 5_000) as never } : undefined,
    );
    const payer = signer.address.toLowerCase();
    const files = new FileClientChannelStorage({
      directory: join(channelDirectory(this.options.dataDir, this.options.terms), payer),
    });
    const storage =
      forRefund && read
        ? chainCheckedStorage(
            files,
            async (channelId) =>
              (await readChannelBalanceAndTotalClaimed(clientSigner, channelId))[0],
          )
        : files;
    const scheme = new BatchSettlementEvmScheme(clientSigner, {
      ...(this.options.salt ? { salt: this.options.salt } : {}),
      storage,
      depositStrategy: (ctx) => {
        // What the channel held for the seller before this deposit: the voucher needs the deposit
        // to be claimable only where this is nothing.
        deposits.unspent = unspentInChannel(ctx);
        return this.keepRefusal(() =>
          channelDeposit(
            {
              minimumDepositAmount: ctx.minimumDepositAmount,
              // What the channel still holds for the seller to charge, not its whole balance: the
              // balance keeps what was already charged, so after a refund it can stay far above
              // the cap with nothing left in the channel.
              currentBalance: unspentInChannel(ctx).toString(),
              ...(ctx.maxDeposit !== undefined ? { maxDeposit: ctx.maxDeposit } : {}),
              capAtomic: this.callRoom,
              ...(this.callWant > 0n ? { wantAtomic: this.callWant } : {}),
              ...sellerMinimum(ctx.paymentRequirements.extra),
            },
            (amount) => this.options.admit(amount, this.holding()),
            deposits,
          ),
        );
      },
    });
    return { scheme, payer, address: signer.address, storage };
  }

  /** Runs a step that may refuse the call, and keeps the typed refusal before it passes on. */
  private async keepRefusal<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (
        error instanceof ChannelDepositRefused ||
        (error instanceof CliError && error.code === 'POLICY_REFUSED')
      )
        this.refusal = error;
      throw error;
    }
  }

  /** Renews the running call's own spend hold: the transport calls it at each byte that comes. */
  renew(): Promise<void> {
    return this.renewHold();
  }

  /**
   * One chat completion, paid from the channel, with its ceiling held to `room`. A 2xx event
   * stream is read by `read`, as it arrives, and settled only once it has ended: what it cost is
   * known only from its usage.
   */
  async post(
    body: string,
    signal: AbortSignal,
    room: bigint,
    read?: (response: Response) => Promise<StreamRead>,
    /** For a call that funds the channel before a long turn: what that turn needs put in. */
    fundAtomic?: bigint,
  ): Promise<BatchAnswer> {
    this.callRoom = room;
    this.callWant = fundAtomic ?? 0n;
    const deposits: { sum: bigint; unspent?: bigint } = { sum: 0n };
    const { scheme, address, storage } = await this.scheme(signal, deposits);
    let signedSends = 0;
    let ceiling: bigint | undefined;
    let channel: ChannelConfig | undefined;
    const { terms } = this.options;
    // What the live 402 offered at another payee than the row names: nothing is signed for it.
    let wrongPayees: string[] = [];
    const client = new x402Client()
      .register('eip155:*', scheme)
      .registerPolicy((_version, offers) => {
        const ours = offers.filter(
          (offer) =>
            offer.scheme === terms.scheme &&
            offer.network === terms.network &&
            offer.asset.toLowerCase() === terms.asset.toLowerCase(),
        );
        wrongPayees = ours
          .filter((offer) => offer.payTo.toLowerCase() !== terms.payTo.toLowerCase())
          .map((offer) => offer.payTo);
        const fit = ours.filter(
          (offer) =>
            offer.payTo.toLowerCase() === terms.payTo.toLowerCase() && BigInt(offer.amount) <= room,
        );
        if (fit[0]) {
          ceiling = BigInt(fit[0].amount);
          this.ceilingAtomic = ceiling;
          const extra = fit[0].extra as
            { receiverAuthorizer?: unknown; withdrawDelay?: unknown } | undefined;
          if (typeof extra?.receiverAuthorizer === 'string')
            channel = {
              payer: address,
              receiverAuthorizer: extra.receiverAuthorizer,
              withdrawDelay: typeof extra.withdrawDelay === 'number' ? extra.withdrawDelay : 900,
            };
        }
        return fit;
      });
    const spend = this.options.authorizer
      ? new VoucherSpend(
          this.options.authorizer,
          new URL(terms.url).host,
          this.options.requestKey ?? `neon:${Date.now()}`,
          this.options.approval,
          this.options.now,
        )
      : undefined;
    this.holding = () => spend?.heldAtomic ?? 0n;
    this.renewHold = () => spend?.renew() ?? Promise.resolve();
    // WHAT WAS SIGNED, kept so a payment the seller did not answer with a charge is never released
    // on its word: the deposit authorization's nonce and expiry are what a chain read can prove.
    client.onAfterPaymentCreation(async (ctx) => {
      const inner = ctx.paymentPayload.payload as {
        type?: string;
        voucher?: { channelId?: string; maxClaimableAmount?: string };
        deposit?: {
          amount?: string;
          authorization?: { erc3009Authorization?: { validBefore?: string; salt?: string } };
        };
      };
      if (inner.voucher?.channelId && /^\d{1,40}$/.test(inner.voucher.maxClaimableAmount ?? ''))
        this.voucher = {
          channelId: inner.voucher.channelId.toLowerCase(),
          maxClaimableAtomic: BigInt(inner.voucher.maxClaimableAmount!),
        };
      if (inner.voucher?.channelId)
        this.paid = {
          channelId: inner.voucher.channelId,
          ...(inner.type === 'deposit' && inner.deposit?.amount
            ? { depositAmount: inner.deposit.amount }
            : {}),
        };
      const auth = inner.deposit?.authorization?.erc3009Authorization;
      // A payload with no deposit pays from the channel alone. After a corrective 402 the SDK can
      // sign the retry as a voucher only, so a deposit signed for the first try is not this
      // call's payment any more: the call is then a voucher-only call.
      if (
        inner.type !== 'deposit' ||
        !auth?.salt ||
        !auth.validBefore ||
        !inner.voucher?.channelId
      ) {
        this.signed = undefined;
        return;
      }
      this.signed = {
        from: address,
        // The nonce `receiveWithAuthorization` consumes, as the scheme derives it.
        nonce: keccak256(
          encodeAbiParameters(
            [{ type: 'bytes32' }, { type: 'uint256' }],
            [inner.voucher.channelId as Hex, BigInt(auth.salt)],
          ),
        ),
        validBefore: auth.validBefore,
        network: terms.network,
        asset: terms.asset,
        // The voucher needs this deposit to be claimable only where nothing waited in the channel.
        onlyThroughDeposit: deposits.unspent === 0n,
      };
    });
    // Before anything is signed: the person's limits, then the channel's config is kept.
    client.onBeforePaymentCreation(async (ctx) => {
      const refused = await spend?.before(BigInt(ctx.selectedRequirements.amount));
      if (refused) {
        this.refusal = new ChannelDepositRefused(refused.reason);
        return refused;
      }
      if (channel && this.options.onChannel) {
        try {
          await this.options.onChannel(channel);
        } catch {
          await spend?.settle(undefined, ceiling ?? room, false);
          return {
            abort: true,
            reason: 'The channel config could not be kept, so nothing was signed.',
          };
        }
      }
      return undefined;
    });
    const base = this.fetcher();
    const watched: typeof fetch = async (input, init) => {
      // The payment wrapper calls fetch with a Request and no init: read its headers too.
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (headers.has('payment-signature')) {
        if (this.signed) await this.options.onDeposit?.(Number(this.signed.validBefore) * 1000);
        signal.throwIfAborted();
        this.transmitted = true;
        signedSends += 1;
      }
      return base(input, { ...init, signal });
    };
    let response: Response;
    try {
      response = await wrapFetchWithPayment(watched, client)(terms.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: read ? 'text/event-stream, application/json' : 'application/json',
        },
        body,
      });
    } catch (error) {
      await spend?.settle(undefined, ceiling ?? room, this.transmitted, this.proofNonce());
      // A payee that is not the row's is told apart from any other refusal to sign.
      if (!this.transmitted && wrongPayees.length > 0 && ceiling === undefined)
        throw new PayeeMismatch(terms.payTo, wrongPayees);
      // The limits or the channel refused it before anything was signed: the refusal as it was.
      if (!this.transmitted && this.refusal) throw this.refusal;
      throw error;
    }
    const ray = response.headers.get('cf-ray') ?? undefined;
    const header = response.headers.get('x-request-cost-atomic');
    const named = header !== null && /^\d+$/.test(header) ? BigInt(header) : undefined;
    const ok = response.status >= 200 && response.status < 300;
    const streamed =
      ok &&
      read !== undefined &&
      /^text\/event-stream/i.test(response.headers.get('content-type') ?? '');
    let text: string | undefined;
    let metered: bigint | undefined;
    if (streamed) {
      try {
        const whole = await read(response);
        text = whole.text;
        // The seller cannot charge above the ceiling its own voucher allowed.
        if (whole.costAtomic !== undefined)
          metered =
            ceiling !== undefined && whole.costAtomic > ceiling ? ceiling : whole.costAtomic;
      } catch (error) {
        // A stream cut after the payment left: what it cost is not known, so it stays counted.
        await spend?.settle(undefined, ceiling ?? room, this.transmitted, this.proofNonce());
        if (error instanceof Error && ray) Object.assign(error, { ray });
        throw error;
      }
    }
    // A STREAM THAT CARRIED A DEPOSIT IS PAID ONLY IF THAT DEPOSIT LANDED. The seller settles a
    // stream only after it ends, and the deposit authorization is valid only for the seller's
    // `maxTimeoutSeconds`: a live turn that ran past that window was served, and the seller could
    // not take the deposit. So the token is asked whether the authorization was used.
    const readStarted = (this.options.now ?? Date.now)();
    const deposit =
      streamed && metered !== undefined && named === undefined && this.signed
        ? await this.depositOutcome(this.signed)
        : undefined;
    const depositRead =
      deposit !== undefined
        ? { outcome: deposit, ms: Math.max(0, (this.options.now ?? Date.now)() - readStarted) }
        : undefined;
    // A VOUCHER-ONLY STREAM (no deposit on this call) is settled at its metered charge. The proof
    // is the seller's rule, not a read: a streamed reply names no charge, and the seller claims a
    // channel's charges on chain later, in batches. The rule matched the seller's own figure on
    // every call checked: three whole replies, and a channel refund that returned exactly its
    // deposit less the metered charges of two streamed calls. A mismatch shows on the channel's
    // next call as a corrective 402 (`corrected` on that call), and in its refund.
    const cost = named ?? (deposit === undefined || deposit === 'landed' ? metered : undefined);
    // A 402 TO A PAID REQUEST WITH NO DEPOSIT: the seller refused the voucher and served nothing.
    // Its status is not proof: the seller keeps the signed voucher, which has no expiry, and can
    // claim it from what the channel holds. So the call stays counted at its ceiling, as any call
    // whose payment left without a charge, until the spend window rolls.
    const refused = response.status === 402 && this.transmitted && !this.signed;
    // The deposit was the only money the voucher could be claimed from, and it expired unused.
    const notCharged = deposit === 'expired' && this.signed?.onlyThroughDeposit === true;
    // A seller's status is not proof that its signature holder cannot use what was signed: a
    // payment that was sent and not answered with a charge stays counted. Only a charge it names,
    // the usage of a stream that ended and is paid for, priced by its rule, or a proof that nothing
    // can be claimed is the charge; an answer without one leaves the exposure keyed by the deposit
    // authorization, which `eververb payments reconcile` releases once the chain shows it expired
    // unused.
    await spend?.settle(
      notCharged ? 0n : cost,
      ceiling ?? room,
      this.transmitted,
      ok && cost !== undefined ? undefined : this.proofNonce(),
    );
    // THE CHANNEL'S LOCAL RECORD, KEPT LIKE A SETTLED CALL'S. The SDK adds a deposit and a charge
    // to it only from a settlement header, which a stream has none of, so the next call signed
    // against a channel the record called empty, and a refund read nothing to return. A stream
    // that ended and is paid for is recorded here as the header would have: its deposit and its
    // metered charge. One whose deposit did not land changes nothing: its channel is retired.
    if (
      streamed &&
      cost !== undefined &&
      named === undefined &&
      ceiling !== undefined &&
      this.paid &&
      !response.headers.has('payment-response') &&
      !response.headers.has('x-payment-response')
    )
      await updateChannelFromSettle(storage, {
        server: { chargedAmount: cost.toString() },
        local: {
          channelId: this.paid.channelId as Hex,
          requestAmount: ceiling.toString(),
          ...(this.paid.depositAmount !== undefined
            ? { depositAmount: this.paid.depositAmount }
            : {}),
        },
      }).catch(() => undefined);
    return {
      status: response.status,
      text: text ?? (await response.text()),
      ...(ceiling !== undefined ? { ceilingAtomic: ceiling } : {}),
      ...(cost !== undefined ? { costAtomic: cost } : {}),
      ...(named === undefined && cost !== undefined ? { metered: true as const } : {}),
      depositedAtomic: deposits.sum,
      ...(channel !== undefined ? { channel } : {}),
      ...(ray !== undefined ? { ray } : {}),
      signedSends,
      ...(deposit !== undefined && deposit !== 'landed' ? { deposit } : {}),
      ...(depositRead !== undefined ? { depositRead } : {}),
      ...(notCharged ? { notCharged: true as const } : {}),
      ...(refused ? { voucherRefused: true as const } : {}),
    };
  }

  /**
   * WHETHER A STREAMED CALL'S DEPOSIT LANDED, by the token's own record of its authorization
   * (`authorizationState`), the read `eververb payments reconcile` makes. It reads until the
   * authorization is used, until the chain's latest block is at or past the authorization's
   * `validBefore` and the state at that block shows it unused (the token then refuses it for
   * good), or until {@link DEPOSIT_PROOF_MAX_MS} has passed, whichever is first. Expiry is the
   * chain's clock, as reconcile reads it, never this machine's: a clock that runs ahead must not
   * withhold a reply the seller can still be paid for. A failed read is no answer: the call is
   * then left to reconcile.
   */
  private async depositOutcome(signed: SignedDeposit): Promise<DepositOutcome> {
    const read = this.options.readContract;
    if (!read) return 'unknown';
    const now = this.options.now ?? Date.now;
    const wait =
      this.options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    const until = now() + DEPOSIT_PROOF_MAX_MS;
    const expiry = BigInt(signed.validBefore);
    for (;;) {
      const block = await this.options.readLatestBlock?.(5_000).catch(() => undefined);
      // The state at the block whose time was read: a node that lags then agrees with itself.
      const args = {
        address: signed.asset as Hex,
        abi: AUTHORIZATION_STATE,
        functionName: 'authorizationState',
        args: [signed.from as Hex, signed.nonce as Hex],
        ...(block ? { blockNumber: block.number } : {}),
      };
      const used = await read(args, 5_000).catch(() => undefined);
      if (used === true) return 'landed';
      if (used === false && block !== undefined && block.timestamp >= expiry) return 'expired';
      if (now() >= until) return 'unknown';
      await wait(DEPOSIT_PROOF_POLL_MS);
    }
  }

  /**
   * The key a call whose charge is not known is counted under: the deposit authorization's nonce,
   * which a chain read can prove unused, where the deposit is what makes the voucher claimable;
   * else the voucher's own key, which the channel's provable end can release.
   */
  private proofNonce(): string | undefined {
    if (this.signed?.onlyThroughDeposit) return this.signed.nonce;
    return this.voucher ? neonVoucherKey(this.voucher) : undefined;
  }

  /**
   * THE COOPERATIVE REFUND of the channel's remainder: the SDK signs a zero-charge refund
   * voucher and the seller returns what is left of the deposit. It is immediate where the
   * seller cooperates. Where it does not, the funds return only through the channel's own
   * timed on-chain withdrawal, which needs gas (`eververb refund` runs it).
   */
  async refund(signal: AbortSignal) {
    const { scheme } = await this.scheme(signal, { sum: 0n }, true);
    return scheme.refund(this.options.terms.url, { fetch: this.fetcher(signal) });
  }
}
