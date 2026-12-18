import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BatchSettlementEvmScheme } from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliError } from '../lib/errors';
import type { SpendPolicy } from '../lib/policy';
import type { EverVerbSigner } from '../lib/wallet/provider';
import { readSpendSummary } from '../lib/wallet/spend';
import { unlockDetails, type UnlockReason } from '../lib/wallet-unlock';
import type { CommandContext } from '../context';
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import { CLIENT_ACCEPTS, requestDecision, RouteSkipped } from './decision';
import { checkEligibility } from './eligibility-check';
import {
  CHANNEL_DEPOSIT_ATOMIC,
  ROUTING_DEPOSIT_TARGET_ATOMIC,
  LEGACY_ROUTING_QUOTE_ATOMIC,
  payerDir,
  unpaidSentence,
} from './fee';
import { BASE, FakeRouter, payerDeps, TEST_POLICY, testSigner } from './fee-test-utils';
import { readRouterMemo, WARM_ABSENT_MS, writeRouterMemo } from './router-memo';
import { DEPOSIT_GATE_TIMEOUT_MS, GATE_TIMEOUT_MS } from './gate';
import { WALLET_REASONS } from './wallet-reasons';
import {
  chainReader,
  PAID_CALL_RESERVE_MS,
  reasonCode,
  RoutingPayer,
  RPC_TIMEOUT_MS,
  SIGNER_RECHECK_MS,
  TOP_UP_TIMEOUT_MS,
  WALLET_LOW_BACKOFF_MS,
  type PayerObservation,
  type RoutingPayerDeps,
} from './routing-payer';

/**
 * The payer against a fake router that speaks the real x402 headers: the stock
 * SDK client builds every deposit and voucher, keeps the channel in its own
 * file storage and recovers from the fake's corrective 402.
 */

const wallet = privateKeyToAccount(generatePrivateKey());
/** The smallest deposit at the fake's quote: the next voucher's shortfall. */
const FLOOR = LEGACY_ROUTING_QUOTE_ATOMIC;
/** A second wallet, the same on every unlock, as the wallet layer's signer
 *  cache makes it. A fresh key per `getSigner` call would make the top-up's own
 *  unlock sign for a different wallet than the call that waited for it. */
const otherWallet = privateKeyToAccount(generatePrivateKey());

let dir: string;
let clock: number;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eververb-payer-'));
  clock = 1_800_000_000_000;
});
/** Every payer a test made, so a background top-up it left running ends
 *  before that test's folder is removed. */
const made: RoutingPayer[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.race([
    Promise.all(made.splice(0).map((p) => p.idle())),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
  await rm(dir, { recursive: true, force: true });
});

/** Holds the timers and the clock still; file I/O and microtasks keep running. */
function holdTime(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
}

/**
 * Timers the payer arms, observed through its injected `timers`, so a test
 * awaits "armed" instead of guessing when the work has started.
 */
function armedTimers() {
  const waiting: { ms: number; resolve: () => void }[] = [];
  const seen: number[] = [];
  const timers: NonNullable<RoutingPayerDeps['timers']> = {
    setTimeout: ((fn: () => void, ms?: number) => {
      const id = globalThis.setTimeout(fn, ms);
      seen.push(ms ?? 0);
      for (const w of waiting.filter((x) => x.ms === ms)) w.resolve();
      return id;
    }) as typeof setTimeout,
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const armed = (ms: number): Promise<void> =>
    seen.includes(ms) ? Promise.resolve() : new Promise((resolve) => waiting.push({ ms, resolve }));
  return { timers, armed };
}

/** Resolves when the router starts holding a paid request on its delay timer. */
function delayArmed(router: FakeRouter): Promise<void> {
  return new Promise((resolve) => {
    router.onDelayArmed = resolve;
  });
}

type PayerOpts = Partial<RoutingPayerDeps> & {
  policy_?: Partial<SpendPolicy>;
  /** The wallet the fake facilitator verifies deposits against. */
  walletAtomic?: bigint | null;
};

function payer(router: FakeRouter, opts: PayerOpts = {}): RoutingPayer {
  const { policy_, walletAtomic, ...rest } = opts;
  if (walletAtomic !== undefined) router.walletAtomic = walletAtomic;
  const p = new RoutingPayer(
    payerDeps(router, dir, wallet, {
      policy: async () => ({ ...TEST_POLICY, ...policy_ }),
      now: () => clock,
      ...rest,
    }),
  );
  made.push(p);
  return p;
}

const ctx = (): CommandContext => ({
  flags: { json: true, timeout: 5_000 },
  dataDir: dir,
  io: {
    stdout: { write: () => true } as unknown as NodeJS.WritableStream,
    stderr: { write: () => true } as unknown as NodeJS.WritableStream,
    isTTY: false,
  },
});

/** One routing call the way the hook and the tool make it. */
async function routeOnce(p: RoutingPayer, router: FakeRouter) {
  return requestDecision(
    'tool',
    { query: 'q' },
    {
      ctx: ctx(),
      baseUrl: BASE,
      fetchImpl: router.fetch,
      timeoutMs: 3_500,
      route: p.routeFor(BASE),
    },
  );
}

/** Why the payer did not pay a call, or undefined for a call it answered. */
function unpaidWhy(outcome: Awaited<ReturnType<typeof routeOnce>>): string | undefined {
  return outcome.status === 'skipped' ? outcome.why : undefined;
}

/** A call the payer could not pay: skipped, and nothing asked of the free route. */
function skippedWhy(outcome: Awaited<ReturnType<typeof routeOnce>>, router: FakeRouter) {
  expect(outcome.status).toBe('skipped');
  expect(router.log.filter((l) => !l.startsWith('POST /api/x402-router/route'))).toEqual([]);
  return unpaidWhy(outcome);
}

/** A router with no `warm` form, as a top-up would have learned it: a
 *  deposit rides the call that needs it, as it did before the form. */
async function noWarm(): Promise<void> {
  await writeRouterMemo(dir, 'warm-absent', BASE, { now: 0, ttlMs: Number.MAX_SAFE_INTEGER });
}

async function channelFiles(): Promise<string[]> {
  return (await readdir(join(payerDir(dir, wallet.address), 'client')).catch(() => [])).sort();
}

/** A getSigner that fails the way the wallet layer classifies it: a CliError carrying `details.unlock`. */
function unlockFails(reason: UnlockReason): () => Promise<never> {
  return async () => {
    throw new CliError('REFUSED', `the wallet cannot sign (${reason})`, {
      details: unlockDetails(reason),
    });
  };
}

describe('RoutingPayer', () => {
  // The SDK supplies the buffer; small wallets use a one-cent target.
  it.each<[string, { amount?: string; walletAtomic?: bigint; perCall?: bigint }, bigint]>([
    ['a $10 wallet signs the $0.05 hint', { walletAtomic: 10_000_000n }, 50_000n],
    ['a $0.50 wallet signs the $0.05 hint', { walletAtomic: 500_000n }, 50_000n],
    ['a $0.10 wallet signs the $0.05 hint', { walletAtomic: 100_000n }, 50_000n],
    ['a wallet one unit below $0.10 uses $0.01', { walletAtomic: 99_999n }, 10_000n],
    ['a $0.06 wallet uses $0.01 even though $0.05 fits', { walletAtomic: 60_000n }, 10_000n],
    ['a $0.05 wallet uses the $0.01 deposit', { walletAtomic: 50_000n }, 10_000n],
    ['a $0.015 wallet shrinks to $0.005', { walletAtomic: 15_000n, amount: '600' }, 5_000n],
    ['the exact voucher deficit leaves one cent', { walletAtomic: 10_600n, amount: '600' }, 600n],
    [
      'a $0.015 per-call limit under a $0.001 quote signs the limit',
      { amount: '1000', perCall: 15_000n },
      15_000n,
    ],
  ])('sizes the deposit: %s', async (_label, o, signed) => {
    const router = new FakeRouter(o.amount !== undefined ? { amount: o.amount } : {});
    const p = payer(router, {
      ...(o.walletAtomic !== undefined ? { walletAtomic: o.walletAtomic } : {}),
      ...(o.perCall !== undefined ? { policy_: { maxAutoSpendAtomic: o.perCall } } : {}),
    });
    const result = await routeOnce(p, router);
    expect(result.status).toBe('decided');
    expect([...router.channels.values()][0]?.balance).toBe(signed);
    expect((await readSpendSummary(dir))?.committedAtomic).toBe(signed.toString());
    // Only the fixed quote uses warm. The cheaper answers deposit inline.
    expect(router.warms).toBe(o.amount === undefined ? 1 : 0);
    expect(router.deposits).toBe(1);
    expect(router.settledFees).toBe(1);
  });

  it('uses the small deposit while keeping one cent available for providers', async () => {
    const router = new FakeRouter({ amount: '600' });
    const p = payer(router, { walletAtomic: 20_000n });
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect([...router.channels.values()][0]?.balance).toBe(10_000n);
    expect((await readSpendSummary(dir))?.committedAtomic).toBe('10000');
  });

  it('refuses a wallet below the reserve plus the deficit as wallet_low, and signs nothing', async () => {
    const router = new FakeRouter();
    const outcome = await routeOnce(payer(router, { walletAtomic: 12_999n }), router);
    expect(skippedWhy(outcome, router)).toBe('wallet_low');
    expect(router.paidRequests()).toBe(0);
  });

  it('shrinks an oversized server hint through the SDK strategy', async () => {
    const router = new FakeRouter({ minDeposit: '90000' });
    const p = payer(router, { walletAtomic: 89_999n });
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect([...router.channels.values()][0]?.balance).toBe(10_000n);
    // The top-up's deposit, then the call's voucher.
    expect(router.deposits).toBe(1);
    expect(router.paidRequests()).toBe(2);
  });

  it('reads once for a deposit and spends existing channel credit without reading again', async () => {
    const router = new FakeRouter();
    const read = vi.fn<NonNullable<RoutingPayerDeps['walletBalance']>>(async () => 60_000n);
    const p = payer(router, { walletBalance: read });
    expect((await routeOnce(p, router)).status).toBe('decided');
    read.mockResolvedValue(null);
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(read).toHaveBeenCalledExactlyOnceWith(wallet.address, expect.any(Number));
    expect(router.deposits).toBe(1);
  });

  it.each([
    { balance: null, amount: '3000' },
    { balance: 12_999n, amount: '3000' },
    { balance: 10_599n, amount: '600' },
    { balance: 10_000n, amount: '600' },
  ])(
    'signs and reserves nothing with balance $balance and quote $amount',
    async ({ balance, amount }) => {
      const router = new FakeRouter({ amount });
      const read = vi.fn(async () => balance);
      const p = payer(router, { walletBalance: read });
      expect(skippedWhy(await routeOnce(p, router), router)).toBe(
        balance === null ? 'balance_unreadable' : 'wallet_low',
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(router.paidRequests()).toBe(0);
      expect(await readSpendSummary(dir)).toBeNull();
    },
  );

  it.each([
    [3_500, RPC_TIMEOUT_MS],
    // The deposit gets one extra second, retained for signing and sending.
    [1_500, 1_500],
  ])('bounds a hanging deposit balance read with a %s ms call budget', async (budget, bound) => {
    const router = new FakeRouter();
    const { timers, armed } = armedTimers();
    let readStarted!: () => void;
    const reading = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const read = vi.fn(() => {
      readStarted();
      return new Promise<bigint | null>(() => {});
    });
    // The call's own budget bounds the read only where the deposit rides
    // the call: a router with no `warm` form.
    await noWarm();
    const p = payer(router, { now: () => Date.now(), timers, walletBalance: read });
    holdTime();
    const pending = requestDecision(
      'tool',
      { query: 'q' },
      {
        ctx: ctx(),
        baseUrl: BASE,
        fetchImpl: router.fetch,
        timeoutMs: budget,
        route: p.routeFor(BASE),
      },
    );
    await reading;
    await armed(bound);
    await vi.advanceTimersByTimeAsync(bound);
    expect(skippedWhy(await pending, router)).toBe('balance_unreadable');
    expect(read).toHaveBeenCalledExactlyOnceWith(wallet.address, bound);
    expect(router.paidRequests()).toBe(0);
    expect(await readSpendSummary(dir)).toBeNull();
  });

  // Production answers `<code>: <detail>`; only the code is matched.
  it.each([
    'invalid_batch_settlement_evm_insufficient_balance: payer balance 0 is less than deposit amount 50000',
    'invalid_batch_settlement_evm_insufficient_balance',
    'insufficient_funds',
    'invalid_exact_evm_insufficient_balance',
    'invalid_exact_evm_insufficient_funds',
    'permit2_insufficient_balance',
    'facilitator_prefixed_insufficient_balance',
    'Facilitator verify failed (400): {"invalidReason":"insufficient_funds","isValid":false}',
  ])('skips as wallet_low on the facilitator reason %j', async (error) => {
    const router = new FakeRouter();
    router.depositError = error;
    const result = await routeOnce(payer(router), router);
    expect(unpaidWhy(result)).toBe('wallet_low');
    expect(router.paidRequests()).toBe(1);
  });

  it('reads the reason code before the detail, which can name another code', () => {
    expect(reasonCode('invalid_batch_settlement_evm_insufficient_balance: payer balance 0')).toBe(
      'invalid_batch_settlement_evm_insufficient_balance',
    );
    expect(
      reasonCode(
        'invalid_batch_settlement_evm_channel_busy: Channel is already processing a request',
      ),
    ).toBe('invalid_batch_settlement_evm_channel_busy');
    expect(reasonCode('invalid_signature: not insufficient_balance')).toBe('invalid_signature');
    expect(reasonCode(undefined)).toBeUndefined();
  });

  it.each([
    'invalid_batch_settlement_evm_invalid_signature',
    'invalid_signature: not insufficient_balance',
    'invalid_exact_evm_failed_to_get_balance',
    'erc20_approval_insufficient_eth_for_gas',
    'invalid_exact_solana_payload_amount_insufficient',
    'batch_settlement_refund_amount_exceeds_balance',
    'A message quoting insufficient_funds',
  ])('skips a deposit refused for %j as payment_failed, with no retry', async (error) => {
    const router = new FakeRouter();
    router.depositError = error;
    expect(unpaidWhy(await routeOnce(payer(router), router))).toBe('payment_failed');
    expect(router.paidRequests()).toBe(1);
  });

  it.each<[string, bigint | null]>([
    ['a $10 wallet', 10_000_000n],
    ['a facilitator that checks nothing', null],
  ])(
    'does not deposit an oversized server hint for a small fee: %s',
    async (_label, walletAtomic) => {
      const router = new FakeRouter({ minDeposit: '1000000' });
      const p = payer(router, { walletAtomic, policy_: { maxAutoSpendAtomic: 1_000_000n } });
      const result = await routeOnce(p, router);
      expect(unpaidWhy(result)).toBeUndefined();
      expect([...router.channels.values()][0]?.balance).toBe(ROUTING_DEPOSIT_TARGET_ATOMIC);
      expect((await readSpendSummary(dir))?.committedAtomic).toBe(
        ROUTING_DEPOSIT_TARGET_ATOMIC.toString(),
      );
    },
  );

  it('uses the SDK fallback when the 402 carries no extra.minDeposit', async () => {
    const router = new FakeRouter({ amount: '1000', minDeposit: null });
    const result = await routeOnce(payer(router), router);
    expect(result.status).toBe('decided');
    expect([...router.channels.values()][0]?.balance).toBe(5_000n);
  });

  it('reserves the last daily deposit only once when two wallets race', async () => {
    const router = new FakeRouter();
    const budget = { sessionBudgetAtomic: CHANNEL_DEPOSIT_ATOMIC };
    const first = payer(router, { policy_: budget });
    const second = payer(router, {
      policy_: budget,
      getSigner: async () => testSigner(otherWallet),
    });
    const results = await Promise.all([routeOnce(first, router), routeOnce(second, router)]);
    expect(results.map(unpaidWhy).filter(Boolean)).toEqual(['budget_reached']);
    expect(router.deposits).toBe(1);
    expect(router.settledFees).toBe(1);
    expect((await readSpendSummary(dir))?.committedAtomic).toBe(CHANNEL_DEPOSIT_ATOMIC.toString());
    expect((await readSpendSummary(dir))?.reservations).toEqual([]);
  });

  it('tops up once every sixteen billed calls, ahead of the call that needs it, counting vouchers once', async () => {
    const router = new FakeRouter();
    const p = payer(router, { policy_: { sessionBudgetAtomic: 2n * CHANNEL_DEPOSIT_ATOMIC } });
    const perDeposit = Number(CHANNEL_DEPOSIT_ATOMIC / LEGACY_ROUTING_QUOTE_ATOMIC);
    expect(perDeposit).toBe(16);
    for (let n = 0; n < perDeposit; n += 1) {
      expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    }
    // The sixteenth call left the channel unable to cover a fee: the top-up ran
    // in the background, before any call asked for it.
    await p.idle();
    expect(router.deposits).toBe(2);
    expect(router.warms).toBe(2);
    const paidBefore = router.paidRequests();
    expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    // The next call is a voucher, with no deposit and no wait.
    expect(router.paidRequests() - paidBefore).toBe(1);
    expect(router.settledFees).toBe(perDeposit + 1);
    expect((await readSpendSummary(dir))?.committedAtomic).toBe(
      (2n * CHANNEL_DEPOSIT_ATOMIC).toString(),
    );
  });

  it('routes on the paid route, unpaid, while the fee is off', async () => {
    const router = new FakeRouter({ paid: false });
    const p = payer(router);
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(router.log).toEqual([
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route unpaid',
    ]);
  });

  it('pays no voucher from a funded channel once the per-call limit is below the fee', async () => {
    const router = new FakeRouter();
    let maxAutoSpendAtomic = TEST_POLICY.maxAutoSpendAtomic;
    const p = payer(router, {
      policy: async () => ({ ...TEST_POLICY, maxAutoSpendAtomic }),
    });
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(router.settledFees).toBe(1);
    // The user turns automatic payment off: the channel still holds the deposit.
    maxAutoSpendAtomic = 0n;
    let unlocks = 0;
    const after = await routeOnce(
      payer(router, {
        policy: async () => ({ ...TEST_POLICY, maxAutoSpendAtomic }),
        getSigner: async () => {
          unlocks += 1;
          throw new Error('not reached');
        },
      }),
      router,
    );
    expect(skippedWhy(after, router)).toBe('limit_below_deposit');
    expect(router.settledFees).toBe(1);
    expect(unlocks).toBe(0);
    // The same payer, too.
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('limit_below_deposit');
    expect(router.settledFees).toBe(1);
  });

  it.each<[string, Partial<SpendPolicy>, string]>([
    ['a daily limit of 0', { sessionBudgetAtomic: 0n }, 'budget_reached'],
    ['an allowlist without the router', { allowlistCreators: ['someone-else'] }, 'not_allowlisted'],
    ['a per-call limit below the fee', { maxAutoSpendAtomic: 2_000n }, 'limit_below_deposit'],
  ])('pays no voucher from a funded channel under %s', async (_label, change, why) => {
    const router = new FakeRouter();
    let policy: SpendPolicy = TEST_POLICY;
    const p = payer(router, { policy: async () => policy });
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(router.settledFees).toBe(1);
    const paidBefore = router.paidRequests();
    // The channel still holds the deposit; the user changes the policy.
    policy = { ...TEST_POLICY, ...change };
    expect(skippedWhy(await routeOnce(p, router), router)).toBe(why);
    expect(router.settledFees).toBe(1);
    expect(router.paidRequests()).toBe(paidBefore);
  });

  it('pays the next fee from a deposit that used the whole day, counting it once', async () => {
    const router = new FakeRouter();
    const p = payer(router, { policy_: { sessionBudgetAtomic: CHANNEL_DEPOSIT_ATOMIC } });
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect((await readSpendSummary(dir))?.committedAtomic).toBe(CHANNEL_DEPOSIT_ATOMIC.toString());
    // The day's budget is spent, by the deposit itself: its fees still pay.
    const next = await routeOnce(p, router);
    expect(next).toMatchObject({ status: 'decided' });
    expect(unpaidWhy(next)).toBeUndefined();
    expect(router.settledFees).toBe(2);
    expect(router.deposits).toBe(1);
    expect((await readSpendSummary(dir))?.committedAtomic).toBe(CHANNEL_DEPOSIT_ATOMIC.toString());
  });

  it('refuses a second deposit the day has no room for, and skips the call', async () => {
    const router = new FakeRouter();
    const p = payer(router, { policy_: { sessionBudgetAtomic: CHANNEL_DEPOSIT_ATOMIC } });
    for (let n = 0; n < Number(CHANNEL_DEPOSIT_ATOMIC / LEGACY_ROUTING_QUOTE_ATOMIC); n += 1) {
      const paid = await routeOnce(p, router);
      expect(paid.status).toBe('decided');
      expect(unpaidWhy(paid)).toBeUndefined();
    }
    // The background top-up the last call started is refused, and holds the
    // next one off: the call that needs it gets that reason, sending nothing paid.
    await p.idle();
    expect(router.deposits).toBe(1);
    const paidBefore = router.paidRequests();
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('budget_reached');
    expect(router.paidRequests()).toBe(paidBefore);
    expect(router.deposits).toBe(1);
    // The deposit counted once; the fees paid from it did not count again.
    expect((await readSpendSummary(dir, { now: () => clock }))?.committedAtomic).toBe(
      CHANNEL_DEPOSIT_ATOMIC.toString(),
    );
  });

  it('makes no deposit for a fee a daily limit of 0 refuses', async () => {
    const router = new FakeRouter();
    const p = payer(router, { policy_: { sessionBudgetAtomic: 0n } });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('budget_reached');
    expect(router.paidRequests()).toBe(0);
    expect(router.deposits).toBe(0);
  });

  it('pays a $0.30 answer with one deposit and one balance read inside a $1 per-call limit', async () => {
    const router = new FakeRouter({ amount: '300000', legacy: true, warmAmount: '3000' });
    const walletBalance = vi.fn(async () => 1_000_000n);
    const p = payer(router, {
      walletBalance,
      policy_: { maxAutoSpendAtomic: 1_000_000n, sessionBudgetAtomic: 5_000_000n },
    });
    expect((await routeOnce(p, router)).status).toBe('decided');
    await p.idle();
    expect(router.paidAmounts).toEqual([300_000n]);
    expect(router.depositedOn).toEqual(['call']);
    expect([...router.channels.values()][0]).toMatchObject({
      balance: 300_000n,
      charged: 300_000n,
    });
    expect(walletBalance).toHaveBeenCalledTimes(1);
    expect(await readSpendSummary(dir)).toMatchObject({
      committedAtomic: '300000',
      reservations: [],
    });
  });

  it.each([
    ['per-call', { maxAutoSpendAtomic: 1_000n }],
    ['daily', { sessionBudgetAtomic: 1_000n }],
  ] as const)(
    'pays a cheaper answer when the fixed warm quote exceeds the %s limit',
    async (_, policy_) => {
      const router = new FakeRouter({ amount: '600', legacy: true, warmAmount: '3000' });
      const p = payer(router, { policy_ });
      expect((await routeOnce(p, router)).status).toBe('decided');
      await p.idle();
      expect(router.paidAmounts).toEqual([600n]);
      expect(router.depositedOn).toEqual(['call']);
      expect((await readSpendSummary(dir))?.committedAtomic).toBe('1000');
    },
  );

  it('uses the current SDK limit when the same payer raises and then lowers its cap', async () => {
    const router = new FakeRouter({ amount: '6000', charge: '6000', legacy: true });
    let maxAutoSpendAtomic = 10_000n;
    const p = payer(router, { policy: async () => ({ ...TEST_POLICY, maxAutoSpendAtomic }) });
    // Observe the actual atomic bound the SDK passes to the signing scheme.
    const payload = vi.spyOn(BatchSettlementEvmScheme.prototype, 'createPaymentPayload');
    try {
      expect((await routeOnce(p, router)).status).toBe('decided');
      maxAutoSpendAtomic = 1_200_000n;
      router.requirement.amount = '1000001';
      expect((await routeOnce(p, router)).status).toBe('decided');
      // The server settled less than the quote. Plenty of credit remains, but
      // neither a larger voucher nor a fallback to the fixed quote is allowed.
      maxAutoSpendAtomic = 6_500n;
      router.requirement.amount = '6501';
      expect(skippedWhy(await routeOnce(p, router), router)).toBe('limit_below_deposit');
      router.requirement.amount = '6500';
      expect((await routeOnce(p, router)).status).toBe('decided');
      expect(router.paidAmounts).toEqual([6_000n, 1_000_001n, 6_500n]);
      expect(router.channels.size).toBe(1);
      expect(router.deposits).toBe(2);
      expect(payload.mock.calls.map(([, , context]) => context?.maxAmountPerPayment)).toEqual([
        '10000',
        '1200000',
        '6500',
      ]);
    } finally {
      payload.mockRestore();
    }
  });

  /**
   * THE PER-ANSWER QUOTE FIRST. A 402 that quotes this answer's own fee and
   * the router's fixed quote beside it is paid at the answer's own fee, below
   * the fixed one too; the fixed one is paid only when it is the only offer.
   */
  it.each([['600'], ['2999'], ['3000'], ['31500'], [TEST_POLICY.maxAutoSpendAtomic.toString()]])(
    'pays a per-answer quote of %s ahead of the fixed quote beside it',
    async (amount) => {
      const router = new FakeRouter({ amount, legacy: true });
      expect((await routeOnce(payer(router), router)).status).toBe('decided');
      expect(router.paidAmounts).toEqual([BigInt(amount)]);
      expect([...router.channels.values()][0]!.charged).toBe(BigInt(amount));
    },
  );

  it('pays the fixed quote when it is the only offer', async () => {
    const router = new FakeRouter();
    expect((await routeOnce(payer(router), router)).status).toBe('decided');
    expect(router.paidAmounts).toEqual([LEGACY_ROUTING_QUOTE_ATOMIC]);
  });

  it.each([0n, 299_999n])(
    'never unlocks or falls back to the fixed quote under a limit of %s',
    async (maxAutoSpendAtomic) => {
      const router = new FakeRouter({ amount: '300000', legacy: true });
      const getSigner = vi.fn(async () => testSigner(wallet));
      const p = payer(router, { policy_: { maxAutoSpendAtomic }, getSigner });
      expect(skippedWhy(await routeOnce(p, router), router)).toBe('limit_below_deposit');
      expect(getSigner).not.toHaveBeenCalled();
      expect(router.log).toEqual(['POST /api/x402-router/route unpaid']);
      expect(await readSpendSummary(dir)).toBeNull();
    },
  );

  /**
   * A DEAR QUOTE KEEPS ITS OFFER. When the channel cannot cover the answer's
   * own quote, the deposit goes inline on the same call and the answer is
   * paid at that quote, never at the fixed one for want of credit. A wallet
   * that cannot fund the deposit pays nothing.
   */
  it('deposits inline for a dear quote on an empty channel and pays that quote', async () => {
    const router = new FakeRouter({ amount: '31500', legacy: true });
    expect(unpaidWhy(await routeOnce(payer(router), router))).toBeUndefined();
    expect(router.deposits).toBe(1);
    expect(router.paidRequests()).toBe(1);
    expect(router.paidAmounts).toEqual([31_500n]);
    expect([...router.channels.values()][0]).toMatchObject({ balance: 50_000n, charged: 31_500n });
  });

  it('tops up inline for a dear quote when fixed warm credit is enough, and pays an exact-credit quote without another inline deposit', async () => {
    const router = new FakeRouter({ amount: '600', legacy: true, warmAmount: '3000' });
    const p = payer(router);
    expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    expect(router.deposits).toBe(1);
    // 49,400 left; a 60,000 quote needs a top-up on the same call.
    router.requirement.amount = '60000';
    expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    expect(router.deposits).toBe(2);
    expect(router.paidAmounts).toEqual([600n, 60_000n]);
    const channel = [...router.channels.values()][0]!;
    expect(channel.balance).toBe(50_000n + ROUTING_DEPOSIT_TARGET_ATOMIC);
    // A quote exactly equal to the credit left is a voucher, with no deposit.
    const left = channel.balance - channel.charged;
    router.requirement.amount = left.toString();
    expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    expect(router.depositedOn.filter((carrier) => carrier === 'call')).toEqual(['call', 'call']);
    expect(router.paidAmounts).toEqual([600n, 60_000n, left]);
    expect(router.settledFees).toBe(3);
  });

  it('pays nothing, not the fixed quote, when the wallet cannot fund a dear quote', async () => {
    const router = new FakeRouter({ amount: '31500', legacy: true });
    const p = payer(router, { walletAtomic: 20_000n });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('wallet_low');
    expect(router.paidRequests()).toBe(0);
    expect(await readSpendSummary(dir)).toBeNull();
    // The next call is still asked, and a cheaper answer still pays from it.
    router.requirement.amount = '600';
    expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    expect(router.paidAmounts).toEqual([600n]);
  });

  it('pays an affordable per-answer offer when a 402 also offers one above the user limit', async () => {
    const router = new FakeRouter({ amount: '2000' });
    const above = {
      ...router.requirement,
      amount: (TEST_POLICY.maxAutoSpendAtomic + 1n).toString(),
    };
    const both = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await router.fetch(input, init);
      const header = response.headers.get('PAYMENT-REQUIRED');
      if (response.status !== 402 || header === null) return response;
      const required = decodePaymentRequiredHeader(header);
      return new Response('{}', {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
            ...required,
            accepts: [above, ...required.accepts],
          }),
        },
      });
    }) as typeof fetch;
    const outcome = await requestDecision(
      'tool',
      { query: 'q' },
      {
        ctx: ctx(),
        baseUrl: BASE,
        fetchImpl: both,
        timeoutMs: 3_500,
        route: payer(router).routeFor(BASE),
      },
    );
    expect(outcome.status).toBe('decided');
    expect([...router.channels.values()][0]!.charged).toBe(2000n);
  });

  it('checks each voucher against the current per-call limit', async () => {
    const router = new FakeRouter({ amount: '1000' });
    let maxAutoSpendAtomic = TEST_POLICY.maxAutoSpendAtomic;
    const p = payer(router, { policy: async () => ({ ...TEST_POLICY, maxAutoSpendAtomic }) });
    expect((await routeOnce(p, router)).status).toBe('decided');
    maxAutoSpendAtomic = 2_000n;
    expect((await routeOnce(p, router)).status).toBe('decided');
    // Below the quote: refused before anything is signed.
    maxAutoSpendAtomic = 999n;
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('limit_below_deposit');
    expect(router.settledFees).toBe(2);
  });

  /**
   * A CHARGE BELOW THE QUOTE IS NO FAULT. Batch settlement lets the server
   * charge less than it quoted (the $0.001 charge under today's $0.003
   * quote): the SDK records the lower charge, and the next voucher builds on
   * it with no corrective 402.
   */
  it('takes a charge below the quote as paid, and builds the next voucher on it', async () => {
    const router = new FakeRouter({ amount: '3000', charge: '1000' });
    const p = payer(router);
    for (let i = 0; i < 3; i += 1) {
      expect(unpaidWhy(await routeOnce(p, router))).toBeUndefined();
    }
    expect(router.settledFees).toBe(3);
    // Three vouchers and the one `warm` call that carried the deposit.
    expect(router.paidRequests()).toBe(4);
    expect(router.warms).toBe(1);
    expect([...router.channels.values()][0]!.charged).toBe(3_000n);
    expect(router.deposits).toBe(1);
  });

  it('pays only the configured router: any other origin or path is refused unsent', async () => {
    const router = new FakeRouter();
    const route = payer(router).routeFor(BASE);
    for (const url of [
      'https://provider.test/api/x402-router/route',
      `${BASE}/api/x402-router`,
      `${BASE}/v1/search`,
    ]) {
      await expect(route.send(url, { method: 'POST', timeoutMs: 3_500 })).rejects.toBeInstanceOf(
        RouteSkipped,
      );
    }
    expect(router.log).toEqual([]);
  });

  it('tells the next route what the top-up deposited, apart from its own calls, once', async () => {
    const router = new FakeRouter();
    const p = payer(router);
    const decideOn = async () => {
      const route = p.routeFor(BASE);
      await requestDecision(
        'tool',
        { query: 'q' },
        { ctx: ctx(), baseUrl: BASE, fetchImpl: router.fetch, timeoutMs: 3_500, route },
      );
      return [route.deposited?.(), route.toppedUp?.()];
    };
    expect(await decideOn()).toEqual([0n, CHANNEL_DEPOSIT_ATOMIC]);
    // The next call pays a voucher from that deposit: nothing new to say.
    expect(await decideOn()).toEqual([0n, 0n]);
    expect(router.deposits).toBe(1);
  });

  it("never deposits on a routing call: the top-up's warm call carries it, then vouchers", async () => {
    const router = new FakeRouter();
    const p = payer(router);
    const first = await routeOnce(p, router);
    expect(first.status).toBe('decided');
    expect(router.deposits).toBe(1);
    expect(router.warms).toBe(1);
    expect(router.settledFees).toBe(1);
    const second = await routeOnce(p, router);
    expect(second.status).toBe('decided');
    expect(router.deposits).toBe(1);
    expect(router.settledFees).toBe(2);
    expect(router.log).toEqual([
      // The call's SDK asks for a deposit: nothing is signed, and the top-up starts.
      'POST /api/x402-router/route unpaid',
      // The top-up: the stock wrapper's 402, then the deposit on a `warm` call.
      'POST /api/x402-router/route warm unpaid',
      'POST /api/x402-router/route warm paid',
      // The call, once more, waited inside its budget: a voucher.
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route paid',
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route paid',
    ]);
    // The channel lives in the SDK's own file storage, in the wallet's folder.
    const files = await channelFiles();
    expect(files).toHaveLength(1);
    const stored = await new FileClientChannelStorage({
      directory: payerDir(dir, wallet.address),
    }).get(files[0]!.replace('.json', ''));
    expect(stored).toMatchObject({
      balance: CHANNEL_DEPOSIT_ATOMIC.toString(),
      chargedCumulativeAmount: (2n * LEGACY_ROUTING_QUOTE_ATOMIC).toString(),
    });
    // The deposit is an automatic payment in the spend ledger; the fees are not.
    expect(await readSpendSummary(dir, { now: () => clock })).toMatchObject({
      committedAtomic: CHANNEL_DEPOSIT_ATOMIC.toString(),
      reservations: [],
    });
  });

  it("sends warm as the server expects it: the fixture, with this build's accepts and harness", async () => {
    const router = new FakeRouter();
    const bodies: unknown[] = [];
    const watching: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = (await request.clone().json()) as { warm?: boolean };
      if (body.warm === true) bodies.push(body);
      return router.fetch(request);
    };
    await routeOnce(payer(router, { fetchImpl: watching, harness: 'codex' }), router);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual({
      schemaVersion: 1,
      warm: true,
      accepts: [...CLIENT_ACCEPTS],
      harness: 'codex',
    });
  });

  it('tops up a new channel when eververb mcp starts, so the first call pays a voucher', async () => {
    const router = new FakeRouter();
    const p = payer(router);
    await p.prewarm();
    await p.topUpIfLow(BASE);
    expect(router.deposits).toBe(1);
    expect(router.log).toEqual([
      'POST /api/x402-router/route warm unpaid',
      'POST /api/x402-router/route warm paid',
    ]);
    const before = router.log.length;
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(router.log.slice(before)).toEqual([
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route paid',
    ]);
    // A funded channel at the next start: nothing is sent.
    const again = payer(router);
    await again.prewarm();
    await again.topUpIfLow(BASE);
    expect(router.log).toHaveLength(before + 2);
  });

  it('makes no start top-up for a wallet that cannot sign, and sends nothing', async () => {
    const router = new FakeRouter();
    const p = payer(router, { getSigner: unlockFails('passphrase_missing') });
    await p.prewarm();
    await p.topUpIfLow(BASE);
    expect(router.log).toEqual([]);
  });

  it.each([
    ['active five-second top-up', 5_000, 0],
    ['top-up still settling after its own deadline', TOP_UP_TIMEOUT_MS + 5_000, TOP_UP_TIMEOUT_MS],
  ])(
    'returns the first free answer inside the hook budget during %s',
    async (_label, delayMs, elapsedMs) => {
      const router = new FakeRouter();
      let freeRequests = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const body = (await request.clone().json()) as { warm?: boolean };
        if (body.warm === true) return router.fetch(request);
        expect(request.headers.has('payment-signature')).toBe(false);
        freeRequests += 1;
        return new Response(JSON.stringify(router.body), {
          headers: { 'content-type': 'application/json' },
        });
      };
      const signer = testSigner(wallet);
      const signTypedData = vi.fn(signer.signTypedData);
      const getSigner = vi.fn(async () => ({ ...signer, signTypedData }));
      const walletBalance = vi.fn(async () => 5_000_000n);
      const p = payer(router, { now: () => Date.now(), fetchImpl, getSigner, walletBalance });
      await p.prewarm();
      holdTime();
      router.delayMs = delayMs;
      const held = delayArmed(router);
      const topping = p.topUpIfLow(BASE);
      await held;
      if (elapsedMs > 0) {
        await vi.advanceTimersByTimeAsync(elapsedMs);
        await topping;
      }
      const signatures = signTypedData.mock.calls.length;
      const unlocks = getSigner.mock.calls.length;
      const balanceReads = walletBalance.mock.calls.length;
      try {
        const started = Date.now();
        let resolvedAt = Infinity;
        const pending = requestDecision(
          'tool',
          { query: 'q' },
          {
            ctx: ctx(),
            baseUrl: BASE,
            fetchImpl,
            timeoutMs: GATE_TIMEOUT_MS,
            route: p.routeFor(BASE),
          },
        ).then((outcome) => {
          resolvedAt = Date.now();
          return outcome;
        });
        await vi.advanceTimersByTimeAsync(GATE_TIMEOUT_MS);
        expect((await pending).status).toBe('decided');
        expect(resolvedAt - started).toBeLessThan(GATE_TIMEOUT_MS);
        expect(freeRequests).toBe(1);
        expect(router.deposits).toBe(0);
        expect(router.settledFees).toBe(0);
        expect(getSigner).toHaveBeenCalledTimes(unlocks);
        expect(signTypedData).toHaveBeenCalledTimes(signatures);
        expect(walletBalance).toHaveBeenCalledTimes(balanceReads);
      } finally {
        await vi.advanceTimersByTimeAsync(delayMs);
        await topping;
        await p.idle();
      }
      expect(router.depositedOn).toEqual(['warm']);
    },
  );

  it('waits for a top-up in flight inside its budget, then pays a voucher', async () => {
    const router = new FakeRouter();
    router.delayMs = 300;
    const p = payer(router, { now: () => Date.now() });
    await p.prewarm();
    const topping = p.topUpIfLow(BASE);
    await delayArmed(router);
    router.delayMs = 0;
    const outcome = await routeOnce(p, router);
    expect(outcome.status).toBe('decided');
    await topping;
    // The unsigned request passed the top-up; only its signed voucher waited.
    expect(router.deposits).toBe(1);
    expect(router.log).toEqual([
      'POST /api/x402-router/route warm unpaid',
      'POST /api/x402-router/route warm paid',
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route paid',
    ]);
  });

  it('says a top-up deposit that lands after its own budget, once it lands', async () => {
    const router = new FakeRouter();
    const p = payer(router, { now: () => Date.now() });
    await p.prewarm();
    holdTime();
    router.delayMs = TOP_UP_TIMEOUT_MS + 2_000;
    const held = delayArmed(router);
    const topping = p.topUpIfLow(BASE);
    await held;
    // The budget ends with the deposit out: the top-up returns, nothing to say yet.
    await vi.advanceTimersByTimeAsync(TOP_UP_TIMEOUT_MS);
    await topping;
    expect(p.routeFor(BASE).toppedUp?.()).toBe(0n);
    // Its claim holds another process's top-up off until the deposit lands.
    const claim = () =>
      readRouterMemo(dir, 'topping-up', BASE, Date.now(), wallet.address.toLowerCase());
    expect(await claim()).not.toBeNull();
    // It lands, and the next leg says it.
    await vi.advanceTimersByTimeAsync(2_000);
    await p.idle();
    expect(router.deposits).toBe(1);
    expect(p.routeFor(BASE).toppedUp?.()).toBe(CHANNEL_DEPOSIT_ATOMIC);
    expect(await claim()).toBeNull();
  });

  it('skips a call whose budget ends before the top-up in flight lands, as no fault', async () => {
    const router = new FakeRouter();
    router.delayMs = 1_500;
    const warned: string[] = [];
    const p = payer(router, { now: () => Date.now(), warn: (l) => warned.push(l) });
    await p.prewarm();
    const topping = p.topUpIfLow(BASE);
    await delayArmed(router);
    const started = Date.now();
    const outcome = await requestDecision(
      'tool',
      { query: 'q' },
      {
        ctx: ctx(),
        baseUrl: BASE,
        fetchImpl: router.fetch,
        timeoutMs: PAID_CALL_RESERVE_MS + 200,
        route: p.routeFor(BASE),
      },
    );
    expect(outcome).toMatchObject({ status: 'skipped', why: 'topping_up', answered: true });
    // It stopped with the paid call's reserve left, after one unsigned challenge.
    expect(Date.now() - started).toBeLessThan(PAID_CALL_RESERVE_MS);
    expect(warned.join('\n')).toMatch(/topping_up \(cause top-up in flight, \d+ms, stage queue\)/);
    expect(unpaidSentence('topping_up')).toBeNull();
    await topping;
    expect(router.log.filter((l) => !l.includes(' warm '))).toEqual([
      'POST /api/x402-router/route unpaid',
    ]);
  });

  it('sends one top-up for two processes on one wallet: the other skips, then pays from it', async () => {
    const router = new FakeRouter();
    let settle!: () => void;
    router.hold = new Promise<void>((r) => (settle = r));
    const a = payer(router, { now: () => Date.now() });
    const b = payer(router, { now: () => Date.now() });
    await a.prewarm();
    const topping = a.topUpIfLow(BASE);
    await delayArmed(router);
    router.hold = null;
    // b meets a's `topping-up` claim: no warm of its own, and no fault.
    expect(unpaidWhy(await routeOnce(b, router))).toBe('deposit_deferred');
    settle();
    await topping;
    expect((await routeOnce(b, router)).status).toBe('decided');
    expect(router.deposits).toBe(1);
    expect(router.log.filter((l) => l.endsWith(' warm paid'))).toHaveLength(1);
  });

  it('lets one of two processes starting together top up the wallet, and the other sends nothing', async () => {
    const router = new FakeRouter();
    let settle!: () => void;
    router.hold = new Promise<void>((r) => (settle = r));
    const a = payer(router, { now: () => Date.now() });
    const b = payer(router, { now: () => Date.now() });
    await Promise.all([a.prewarm(), b.prewarm()]);
    const both = Promise.all([a.topUpIfLow(BASE), b.topUpIfLow(BASE)]);
    await delayArmed(router);
    settle();
    await both;
    expect(router.deposits).toBe(1);
    expect(router.log.filter((l) => l.includes(' warm '))).toEqual([
      'POST /api/x402-router/route warm unpaid',
      'POST /api/x402-router/route warm paid',
    ]);
  });

  it('holds the next top-up off after a refusal, and says the refusal on the calls that need it', async () => {
    const router = new FakeRouter();
    let walletAtomic = 0n;
    let reads = 0;
    const warned: string[] = [];
    const p = payer(router, {
      walletBalance: async () => ((reads += 1), walletAtomic),
      warn: (l) => warned.push(l),
    });
    const outcome = await routeOnce(p, router);
    // The call's own 402 asked for the deposit, so its skip says the router answered.
    expect(outcome).toMatchObject({
      status: 'skipped',
      why: 'wallet_low',
      answered: true,
    });
    expect(warned.filter((l) => l.includes('top-up wallet_low'))).toHaveLength(1);
    // Funded within the backoff: the next call still gets the refusal, with
    // no second balance read and no top-up.
    walletAtomic = 10_000_000n;
    const asked = router.log.filter((l) => l.includes(' warm ')).length;
    expect(reads).toBe(1);
    const again = await routeOnce(p, router);
    expect(unpaidWhy(again)).toBe('wallet_low');
    expect(router.log.filter((l) => l.includes(' warm '))).toHaveLength(asked);
    expect(reads).toBe(1);
    // Past it, the call that needs a deposit starts the next top-up and pays.
    clock += WALLET_LOW_BACKOFF_MS[0]!;
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(router.deposits).toBe(1);
  });

  it.each<[string, PayerOpts, number]>([
    ['a wallet too low stops at 2 minutes', { walletAtomic: 0n }, 120_000],
    [
      'a budget refusal goes on to 10 minutes',
      { policy_: { sessionBudgetAtomic: FLOOR - 1n } },
      600_000,
    ],
  ])('backs refused top-ups off 30 s, then 2 min, then: %s', async (_label, opts, third) => {
    const router = new FakeRouter();
    const p = payer(router, opts);
    const topUps = () => router.log.filter((l) => l.endsWith(' warm unpaid')).length;
    for (const [n, wait] of [30_000, 120_000, third].entries()) {
      // The call that needs a deposit starts a top-up, which is refused.
      await routeOnce(p, router);
      expect(topUps()).toBe(n + 1);
      // A moment before its backoff ends, the next call starts none.
      clock += wait - 1;
      await routeOnce(p, router);
      expect(topUps()).toBe(n + 1);
      clock += 1;
    }
    await routeOnce(p, router);
    expect(topUps()).toBe(4);
  });

  it.each<[string, () => Promise<Response>]>([
    ['a rate limit', async () => new Response('{}', { status: 429 })],
    [
      'no connection',
      async () => {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      },
    ],
  ])(
    'skips with no notice and no unreachable pause when the top-up meets %s, and backs off',
    async (_label, answer) => {
      const router = new FakeRouter();
      let warms = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (!(await request.clone().text()).includes('"warm":true')) return router.fetch(request);
        warms += 1;
        return answer();
      };
      const p = payer(router, { fetchImpl });
      const call = () =>
        requestDecision(
          'tool',
          { query: 'q' },
          { ctx: ctx(), baseUrl: BASE, fetchImpl, timeoutMs: 3_500, route: p.routeFor(BASE) },
        );
      // A skip of its own, never the router "unreachable": this call reached it.
      expect(await call()).toMatchObject({ status: 'skipped', why: 'top_up_unavailable' });
      expect(unpaidSentence('top_up_unavailable')).toBeNull();
      expect(warms).toBe(1);
      // Held off: the next call that needs a deposit sends no second top-up.
      expect(await call()).toMatchObject({ status: 'skipped', why: 'top_up_unavailable' });
      expect(warms).toBe(1);
    },
  );

  it('starts the 10-minute schedule from 30 s when a server error follows wallet_low refusals', async () => {
    const router = new FakeRouter();
    let walletAtomic = 0n;
    let failing = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (failing && request.headers.has('payment-signature')) {
        return new Response('{}', { status: 502 });
      }
      return router.fetch(request);
    };
    const p = payer(router, { walletBalance: async () => walletAtomic, fetchImpl });
    const topUps = () => router.log.filter((l) => l.endsWith(' warm unpaid')).length;
    for (let n = 0; n < 3; n += 1) {
      expect(unpaidWhy(await routeOnce(p, router))).toBe('wallet_low');
      clock += 120_000;
    }
    // Funded, and the next top-up meets a server error.
    walletAtomic = 10_000_000n;
    failing = true;
    expect(unpaidWhy(await routeOnce(p, router))).toBe('payment_failed');
    const before = topUps();
    failing = false;
    clock += 30_000;
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(topUps()).toBe(before + 1);
  });

  it('remembers a router with no warm form for an hour, and deposits on the call itself meanwhile', async () => {
    const router = new FakeRouter({ warm: false });
    const warned: string[] = [];
    const p = payer(router, { warn: (l) => warned.push(l) });
    const first = await routeOnce(p, router);
    expect(first.status).toBe('decided');
    expect(router.warms).toBe(0);
    expect(router.deposits).toBe(1);
    expect(router.log).toEqual([
      'POST /api/x402-router/route unpaid',
      // The server refused the field: nothing settled, the deposit given back.
      'POST /api/x402-router/route warm unpaid',
      'POST /api/x402-router/route warm paid',
      // Today's behaviour: the deposit rides the call.
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route paid',
    ]);
    expect(warned.join('\n')).toContain('top-up: the router has no warm form (http 400)');
    expect(await readRouterMemo(dir, 'warm-absent', BASE, clock)).toMatchObject({
      until: clock + WARM_ABSENT_MS,
    });
    // The refused deposit was released; the one on the call counts once.
    expect((await readSpendSummary(dir, { now: () => clock }))?.committedAtomic).toBe(
      CHANNEL_DEPOSIT_ATOMIC.toString(),
    );
    // Another process within the hour, on a new wallet, deposits on its call and sends no warm.
    const other = payer(router, {
      getSigner: async () => testSigner(otherWallet),
    });
    const before = router.log.length;
    expect((await routeOnce(other, router)).status).toBe('decided');
    expect(router.log.slice(before)).toEqual([
      'POST /api/x402-router/route unpaid',
      'POST /api/x402-router/route paid',
    ]);
  });

  it('honors a small per-call limit and refuses one below the required voucher', async () => {
    const router = new FakeRouter();
    const under = payer(router, {
      policy_: { maxAutoSpendAtomic: CHANNEL_DEPOSIT_ATOMIC },
    });
    expect((await routeOnce(under, router)).status).toBe('decided');
    expect([...router.channels.values()][0]?.balance).toBe(CHANNEL_DEPOSIT_ATOMIC);
    // A wallet with no channel yet, under a limit below the required voucher.
    const fresh = new FakeRouter();
    const p = payer(fresh, {
      policy_: { maxAutoSpendAtomic: FLOOR - 1n },
      getSigner: async () => testSigner(otherWallet),
    });
    expect(skippedWhy(await routeOnce(p, fresh), fresh)).toBe('limit_below_deposit');
    expect(fresh.paidRequests()).toBe(0);
    expect(fresh.deposits).toBe(0);
    // Only the first deposit counted.
    expect((await readSpendSummary(dir, { now: () => clock }))?.committedAtomic).toBe(
      CHANNEL_DEPOSIT_ATOMIC.toString(),
    );
  });

  it('uses just the daily headroom for a top-up and spends that credit only once', async () => {
    await noWarm();
    const router = new FakeRouter({ amount: '20000', legacy: true });
    const p = payer(router, { policy_: { sessionBudgetAtomic: 54_000n } });
    expect((await routeOnce(p, router)).status).toBe('decided');
    // $0.03 remains in the channel. The next fee needs a top-up, and only
    // $0.004 of the daily budget remains for the deposit.
    router.requirement.amount = '31000';
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect([...router.channels.values()][0]).toMatchObject({ balance: 54_000n, charged: 51_000n });
    router.requirement.amount = '3000';
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('budget_reached');
    expect(router.paidAmounts).toEqual([20_000n, 31_000n, 3_000n]);
    expect(router.deposits).toBe(2);
    expect(await readSpendSummary(dir)).toMatchObject({
      committedAtomic: '54000',
      reservations: [],
    });
  });

  it('refuses a fee larger than the remaining daily budget without paying the fixed quote', async () => {
    const router = new FakeRouter({ amount: '300000', legacy: true });
    const p = payer(router, {
      policy_: { maxAutoSpendAtomic: 1_000_000n, sessionBudgetAtomic: 299_999n },
    });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('budget_reached');
    expect(router.paidRequests()).toBe(0);
    expect((await readSpendSummary(dir, { now: () => clock }))?.reservations ?? []).toEqual([]);
  });

  // Doctor sizes the deposit as the payer does, and predicts the facilitator's
  // refusal from the balance it reads; the payer reads only when depositing.
  it.each<[string, Partial<SpendPolicy>, bigint, string | undefined, bigint?]>([
    ['$0.10 daily budget', { sessionBudgetAtomic: 100_000n }, 500_000n, undefined],
    ['$0.10 per-call limit', { maxAutoSpendAtomic: 100_000n }, 500_000n, undefined],
    ['daily budget below the hint', { sessionBudgetAtomic: 4_000n }, 500_000n, undefined, 4_000n],
    [
      'daily budget below the quote',
      { sessionBudgetAtomic: FLOOR - 1n },
      500_000n,
      'budget_reached',
    ],
    [
      'router outside the allowlist',
      { allowlistCreators: ['someone-else'] },
      500_000n,
      'not_allowlisted',
    ],
    ['a wallet with less than the voucher available after the reserve', {}, 12_999n, 'wallet_low'],
    ['a shrunken small-wallet deposit', {}, 15_000n, undefined, 5_000n],
    ['the exact voucher deficit above the reserve', {}, 13_000n, undefined, 3_000n],
  ])('doctor and the payer agree: %s', async (_label, policy_, balance, why, deposit) => {
    const router = new FakeRouter();
    const eligibility = await checkEligibility({
      dataDir: dir,
      env: {},
      policy: { ...TEST_POLICY, ...policy_ },
      rpcUrl: 'https://rpc.test',
      host: new URL(BASE).host,
      timeoutMs: 1_000,
      provider: {
        id: 'test',
        describe: async () => ({
          address: wallet.address,
          provider: 'test',
          credentialSource: 'env',
          policyEnforcement: 'client-only',
        }),
        getSigner: async () => testSigner(wallet),
        verify: async () => ({ status: 'verified', detail: 'test', source: 'key-env' }),
        diagnostics: async () => ({ warnings: [] }),
      },
      readBalance: async () => balance,
      readCredit: async () => 0n,
      readSpent: async () => 0n,
    });
    expect(eligibility.canPayRouting).toMatchObject(
      why === undefined ? { status: 'ready' } : { status: 'blocked', reason: why },
    );
    const result = await routeOnce(payer(router, { policy_, walletAtomic: balance }), router);
    expect(unpaidWhy(result)).toBe(why);
    expect(router.deposits).toBe(why === undefined ? 1 : 0);
    expect((await readSpendSummary(dir, { now: () => clock }))?.committedAtomic ?? '0').toBe(
      why === undefined ? (deposit ?? CHANNEL_DEPOSIT_ATOMIC).toString() : '0',
    );
  });

  /** `router`, except that a request carrying a payment gets `answer` instead. */
  function paidAnswer(router: FakeRouter, answer: () => Promise<Response>): typeof fetch {
    return async (input, init) => {
      const request = new Request(input, init);
      return request.headers.has('payment-signature') ? answer() : router.fetch(request);
    };
  }

  // The server settles nothing on an answered 4xx or 5xx (tenjin#951), so
  // those give the deposit back; an answer that never came may hide a settled
  // deposit, so it stays counted.
  it.each([
    ['an answered 402 releases it', async () => new Response('{}', { status: 402 }), '0'],
    ['an answered 500 releases it', async () => new Response('{}', { status: 500 }), '0'],
    [
      'a lost answer keeps it counted',
      async (): Promise<Response> => {
        throw new TypeError('fetch failed');
      },
      CHANNEL_DEPOSIT_ATOMIC.toString(),
    ],
  ])('settles a sent deposit in the ledger: %s', async (_label, answer, committed) => {
    const router = new FakeRouter();
    const fetchImpl = paidAnswer(router, answer);
    const p = payer(router, { fetchImpl });
    const route = p.routeFor(BASE);
    const outcome = await requestDecision(
      'tool',
      { query: 'q' },
      { ctx: ctx(), baseUrl: BASE, fetchImpl, timeoutMs: 3_500, route },
    );
    // The top-up's deposit failed, and the call that waited on it says so.
    expect(skippedWhy(outcome, router)).toBe('payment_failed');
    expect(await readSpendSummary(dir, { now: () => clock })).toMatchObject({
      committedAtomic: committed,
      reservations: [],
    });
  });

  it('counts a deposit from the moment it is sent, before any answer', async () => {
    const router = new FakeRouter();
    let seen: string | undefined;
    const fetchImpl = paidAnswer(router, async () => {
      seen = (await readSpendSummary(dir, { now: () => clock }))?.committedAtomic;
      throw new TypeError('fetch failed');
    });
    const p = payer(router, { fetchImpl });
    const route = p.routeFor(BASE);
    await requestDecision(
      'tool',
      { query: 'q' },
      { ctx: ctx(), baseUrl: BASE, fetchImpl, timeoutMs: 3_500, route },
    );
    // A process killed at this point leaves the deposit counted.
    expect(seen).toBe(CHANNEL_DEPOSIT_ATOMIC.toString());
  });

  it('recovers through the SDK after a lost answer: a corrective 402, one retry, no second charge', async () => {
    const router = new FakeRouter();
    const p = payer(router);
    await routeOnce(p, router);
    router.abortAfterSettle = true;
    const lost = await routeOnce(p, router);
    expect(skippedWhy(lost, router)).toBe('payment_failed');
    expect(router.settledFees).toBe(2);
    const paidBefore = router.paidRequests();
    const next = await routeOnce(p, router);
    expect(next.status).toBe('decided');
    expect(router.paidRequests() - paidBefore).toBe(2);
    // The stale voucher was refused, the SDK resynced from the wallet's own
    // last voucher, and the retry was charged once.
    expect(router.settledFees).toBe(3);
    expect(router.deposits).toBe(1);
    expect([...router.channels.values()][0]!.charged).toBe(3n * LEGACY_ROUTING_QUOTE_ATOMIC);
  });

  it('skips a call whose socket reset, with no second request, unpaid', async () => {
    const router = new FakeRouter();
    const p = payer(router);
    const route = p.routeFor(BASE);
    let resets = 0;
    const resetOnce: typeof fetch = async (input, init) => {
      if (resets === 0) {
        resets += 1;
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        });
      }
      return router.fetch(input, init);
    };
    const outcome = await requestDecision(
      'tool',
      { query: 'q' },
      { ctx: ctx(), baseUrl: BASE, fetchImpl: resetOnce, timeoutMs: 3_500, route },
    );
    expect(skippedWhy(outcome, router)).toBe('payment_failed');
    expect(router.log).toEqual([]);
    expect(router.settledFees).toBe(0);
  });

  it('shares one channel and its one deposit between processes that take turns', async () => {
    const router = new FakeRouter();
    const a = payer(router);
    const b = payer(router);
    for (const p of [a, b, a, b]) {
      expect((await routeOnce(p, router)).status).toBe('decided');
    }
    expect(router.channels.size).toBe(1);
    expect(router.deposits).toBe(1);
    expect(router.settledFees).toBe(4);
    // Nothing but the SDK's channel storage in the wallet's folder.
    expect(await readdir(payerDir(dir, wallet.address))).toEqual(['client']);
  });

  it("skips a call, unpaid, when another process's call is in flight on the channel", async () => {
    const router = new FakeRouter();
    await routeOnce(payer(router), router);
    router.delayMs = 200;
    const outcomes = await Promise.all([
      routeOnce(payer(router), router),
      routeOnce(payer(router), router),
    ]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['decided', 'skipped']);
    expect(outcomes.map(unpaidWhy).sort()).toEqual(['channel_busy', undefined]);
    expect(router.log.filter((l) => l === 'POST /api/x402-router unpaid')).toHaveLength(0);
    expect(router.channels.size).toBe(1);
    expect(router.deposits).toBe(1);
    // The refused voucher was charged nothing; the next call continues the total.
    expect(router.settledFees).toBe(2);
    router.delayMs = 0;
    expect((await routeOnce(payer(router), router)).status).toBe('decided');
    expect(router.settledFees).toBe(3);
    expect([...router.channels.values()][0]!.charged).toBe(3n * LEGACY_ROUTING_QUOTE_ATOMIC);
  });

  it('takes turns inside one process: parallel calls share one channel and never collide', async () => {
    const router = new FakeRouter();
    router.delayMs = 20;
    const p = payer(router);
    const outcomes = await Promise.all([
      routeOnce(p, router),
      routeOnce(p, router),
      routeOnce(p, router),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(['decided', 'decided', 'decided']);
    expect(router.channels.size).toBe(1);
    expect(router.settledFees).toBe(3);
  });

  it("counts a queued call's budget from when it was sent, not from when its turn came", async () => {
    const router = new FakeRouter();
    const { timers, armed } = armedTimers();
    const p = payer(router, { now: () => Date.now(), timers });
    await routeOnce(p, router);
    router.delayMs = 300;
    const route = p.routeFor(BASE);
    holdTime();
    const call = (timeoutMs: number) =>
      requestDecision(
        'tool',
        { query: 'q' },
        { ctx: ctx(), baseUrl: BASE, fetchImpl: router.fetch, timeoutMs, route },
      );
    // The second waits behind the first for longer than its own budget.
    // The first must hold the channel before the second is sent: each call
    // reads the memo from disk first, so sending both at once races their order.
    const held = delayArmed(router);
    const firstCall = call(3_500);
    await held;
    const secondCall = call(100);
    await armed(100);
    await vi.advanceTimersByTimeAsync(300);
    const [first, second] = await Promise.all([firstCall, secondCall]);
    expect(first.status).toBe('decided');
    expect(second).toEqual({ status: 'skipped', why: 'busy' });
  });

  /** An RPC that never answers, the way viem's own fetch sees one. */
  const hangingRpc = (() => {
    let calls = 0;
    const fetchFn = ((_url: unknown, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }) as typeof fetch;
    return { fetchFn, calls: () => calls };
  })();

  it.each([
    ['its own 2 s', 3_500, RPC_TIMEOUT_MS],
    ["the call's smaller budget", 800, 800],
  ])(
    "skips the call within %s when the SDK's chain read hangs, sending nothing",
    async (_label, budgetMs, boundMs) => {
      const router = new FakeRouter();
      const before = hangingRpc.calls();
      const p = payer(router, {
        now: () => Date.now(),
        readContract: chainReader('http://rpc.test', hangingRpc.fetchFn),
      });
      const route = p.routeFor(BASE);
      const started = Date.now();
      const outcome = await requestDecision(
        'tool',
        { query: 'q' },
        { ctx: ctx(), baseUrl: BASE, fetchImpl: router.fetch, timeoutMs: budgetMs, route },
      );
      const took = Date.now() - started;
      expect(unpaidWhy(outcome)).toBe('chain_unreadable');
      // One request, no retry, cut at the bound.
      expect(hangingRpc.calls() - before).toBe(1);
      expect(took).toBeGreaterThanOrEqual(boundMs - 50);
      expect(took).toBeLessThan(boundMs + 400);
      expect(router.paidRequests()).toBe(0);
    },
    10_000,
  );

  const noWallet = async (): Promise<never> => {
    throw new CliError('WALLET_MISSING', 'no wallet');
  };
  const locked = async (): Promise<never> => {
    throw new Error('passphrase needed');
  };

  it.each([
    ['no wallet', noWallet],
    ['a locked wallet', locked],
  ])(
    'asks the server before the wallet: with the fee off, %s is never touched',
    async (_l, fail) => {
      const router = new FakeRouter({ paid: false });
      let unlocks = 0;
      const p = payer(router, { getSigner: () => ((unlocks += 1), fail()) });
      expect((await routeOnce(p, router)).status).toBe('decided');
      expect(unlocks).toBe(0);
    },
  );

  it('skips a call with no wallet once the server charges the fee, in one request', async () => {
    const router = new FakeRouter();
    const p = payer(router, { getSigner: noWallet });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('no_wallet');
    expect(router.log).toEqual(['POST /api/x402-router/route unpaid']);
  });

  it.each([false, true])(
    'asks again after a no-wallet block when the next answer requires payment: %s',
    async (paid) => {
      const options = { paid: true };
      const router = new FakeRouter(options);
      const signer = testSigner(wallet);
      const sign = vi.spyOn(signer, 'signTypedData');
      const getSigner = vi.fn(async () => signer).mockImplementationOnce(noWallet);
      const walletBalance = vi.fn(async () => 10_000_000n);
      const observe = vi.fn();
      const p = payer(router, { getSigner, walletBalance, observe });
      expect(skippedWhy(await routeOnce(p, router), router)).toBe('no_wallet');
      const observations = observe.mock.calls.length;
      getSigner.mockClear();
      options.paid = paid;

      const next = await routeOnce(p, router);
      if (paid) {
        expect(next).toMatchObject({ status: 'skipped', why: 'no_wallet', answered: true });
      } else {
        expect(next).toMatchObject({ status: 'decided', decision: router.body });
      }
      expect(router.log).toEqual([
        'POST /api/x402-router/route unpaid',
        'POST /api/x402-router/route unpaid',
      ]);
      expect(getSigner).not.toHaveBeenCalled();
      expect(walletBalance).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
      expect(router.paidRequests()).toBe(0);
      expect(observe).toHaveBeenCalledTimes(observations);
    },
  );

  it('pays nothing when the wallet cannot be unlocked, and an unclassified failure is wallet_locked', async () => {
    const router = new FakeRouter();
    const warned: string[] = [];
    const p = payer(router, {
      getSigner: async () => {
        throw new Error('passphrase needed');
      },
      warn: (line) => warned.push(line),
    });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('wallet_locked');
    expect(router.paidRequests()).toBe(0);
    // The error's own message is still the one diagnostic line.
    expect(warned.join('\n')).toContain('passphrase needed');
    // The fallback is unknown, never a block.
    expect(p.signVerdict()).toMatchObject({ status: 'unknown', reason: 'wallet_locked' });
  });

  it.each<UnlockReason>([
    'no_wallet',
    'wallet_corrupt',
    'env_key_invalid',
    'passphrase_missing',
    'passphrase_wrong',
    'env_passphrase_wrong',
    'keychain_locked',
    'unlock_timeout',
  ])('skips with the classified reason when the unlock fails with %s', async (reason) => {
    const router = new FakeRouter();
    const p = payer(router, { getSigner: unlockFails(reason) });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe(reason);
    expect(router.paidRequests()).toBe(0);
  });

  it('refuses a wallet below the required top-up before signing', async () => {
    const router = new FakeRouter();
    const p = payer(router, { walletAtomic: FLOOR - 1n });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('wallet_low');
    expect(router.paidRequests()).toBe(0);
    expect(router.deposits).toBe(0);
  });

  it('applies the creator allowlist to a deposit', async () => {
    const router = new FakeRouter();
    const p = payer(router, { policy_: { allowlistCreators: ['someone.else'] } });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('not_allowlisted');
    expect(router.paidRequests()).toBe(0);
  });
});

describe('RoutingPayer and the call budget', () => {
  /** One call with its own budget, in real time, and the lines the payer warned. */
  function timed(router: FakeRouter, timers?: RoutingPayerDeps['timers']) {
    const warned: string[] = [];
    const p = payer(router, { now: () => Date.now(), warn: (line) => warned.push(line), timers });
    const call = async (timeoutMs: number) => {
      const route = p.routeFor(BASE);
      return requestDecision(
        'tool',
        { query: 'q' },
        { ctx: ctx(), baseUrl: BASE, fetchImpl: router.fetch, timeoutMs, route },
      );
    };
    return { p, call, warned };
  }

  async function storedChannel() {
    const files = await channelFiles();
    return new FileClientChannelStorage({ directory: payerDir(dir, wallet.address) }).get(
      files[0]!.replace('.json', ''),
    );
  }

  it('waits past the gate budget for a call that carries a deposit, on a router with no warm form', async () => {
    await noWarm();
    const router = new FakeRouter();
    router.delayMs = 400;
    const { call } = timed(router);
    // 200 ms is the caller's budget; the deposit adds the hook leg's rest.
    expect((await call(200)).status).toBe('decided');
    expect(router.deposits).toBe(1);
  });

  it('returns an inline deposit still out at the longer budget as no fault, and records it when it lands', async () => {
    await noWarm();
    const router = new FakeRouter();
    router.delayMs = DEPOSIT_GATE_TIMEOUT_MS - GATE_TIMEOUT_MS + 600;
    const { call, warned } = timed(router);
    const started = Date.now();
    expect(await call(200)).toEqual({
      status: 'skipped',
      why: 'deadline_after_payment_sent',
      answered: true,
    });
    expect(Date.now() - started).toBeLessThan(DEPOSIT_GATE_TIMEOUT_MS - GATE_TIMEOUT_MS + 500);
    router.delayMs = 0;
    // Queued behind the late answer, then a voucher from the recorded channel.
    expect((await call(3_500)).status).toBe('decided');
    expect(router.deposits).toBe(1);
    expect(router.paidRequests()).toBe(2);
    expect(await storedChannel()).toMatchObject({
      balance: CHANNEL_DEPOSIT_ATOMIC.toString(),
      chargedCumulativeAmount: (2n * LEGACY_ROUTING_QUOTE_ATOMIC).toString(),
    });
    expect((await readSpendSummary(dir))?.reservations).toEqual([]);
    expect(warned.join('\n')).toMatch(
      /deadline_after_payment_sent \(cause late http 200, \d+ms, stage deposit\)/,
    );
  });

  it('bounds a dear quote’s inline deposit by the longer deadline and records a late settlement', async () => {
    const router = new FakeRouter({ amount: '31500', legacy: true, warmAmount: '3000' });
    const { timers } = armedTimers();
    const { p, call } = timed(router, timers);
    holdTime();
    const extendedBudget = 200 + DEPOSIT_GATE_TIMEOUT_MS - GATE_TIMEOUT_MS;
    router.delayMs = extendedBudget + 400;
    const held = delayArmed(router);
    const answer = call(200);
    await held;
    expect(router.warms).toBe(0);
    expect((await readSpendSummary(dir))?.committedAtomic).toBe('50000');
    await vi.advanceTimersByTimeAsync(extendedBudget);
    expect(await answer).toEqual({
      status: 'skipped',
      why: 'deadline_after_payment_sent',
      answered: true,
    });
    await vi.advanceTimersByTimeAsync(400);
    await p.idle();
    expect(router.depositedOn).toEqual(['call']);
    expect(router.paidAmounts).toEqual([31_500n]);
    expect(await storedChannel()).toMatchObject({
      balance: '50000',
      chargedCumulativeAmount: '31500',
    });
    expect((await readSpendSummary(dir))?.reservations).toEqual([]);
  });

  it('keeps the gate budget for a voucher, and lets one still out finish', async () => {
    const router = new FakeRouter();
    const { call, warned } = timed(router);
    expect((await call(3_500)).status).toBe('decided');
    router.delayMs = 600;
    const started = Date.now();
    expect(await call(200)).toEqual({
      status: 'skipped',
      why: 'deadline_after_payment_sent',
      answered: true,
    });
    // Not lengthened: no deposit rode on it.
    expect(Date.now() - started).toBeLessThan(500);
    router.delayMs = 0;
    expect((await call(3_500)).status).toBe('decided');
    // The late voucher was recorded: the next one continued the total.
    expect(router.paidRequests()).toBe(4);
    expect(router.warms).toBe(1);
    expect(router.settledFees).toBe(3);
    expect(warned.join('\n')).toContain('stage voucher');
  });

  it('still aborts a call whose budget ends before anything is paid', async () => {
    const router = new FakeRouter();
    // A probe that answers only after the budget, and honors the abort.
    const slowProbe: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      await new Promise((resolve, reject) => {
        setTimeout(resolve, 400);
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
      });
      return router.fetch(request);
    };
    const { p, warned } = timed(router);
    const route = p.routeFor(BASE);
    const outcome = await requestDecision(
      'tool',
      { query: 'q' },
      { ctx: ctx(), baseUrl: BASE, fetchImpl: slowProbe, timeoutMs: 200, route },
    );
    expect(outcome).toEqual({ status: 'skipped', why: 'payment_failed' });
    expect(router.paidRequests()).toBe(0);
    expect(warned.join('\n')).toContain('payment_failed (cause timeout');
  });

  it('gives up on a queued call at its own deadline instead of waiting out a detached payment', async () => {
    const router = new FakeRouter();
    const { timers, armed } = armedTimers();
    const { call, warned } = timed(router, timers);
    expect((await call(3_500)).status).toBe('decided');
    // The next voucher answers after 1.5 s, past its 200 ms budget: it detaches.
    router.delayMs = 1_500;
    holdTime();
    const held = delayArmed(router);
    const ahead = call(200);
    const started = Date.now();
    await Promise.all([held, armed(200)]);
    const queuedCall = call(300);
    await armed(300);
    await vi.advanceTimersByTimeAsync(300);
    const queued = await queuedCall;
    expect(queued).toEqual({ status: 'skipped', why: 'busy' });
    expect(Date.now() - started).toBeLessThan(1_200);
    await vi.advanceTimersByTimeAsync(1_500);
    await ahead;
    // Every unanswered call says so once, a queued one included.
    expect(warned.join('\n')).toMatch(/busy \(cause queued, \d+ms, stage queue\)/);
  });

  it('reports a paid call whose body stalls past its time as sent, not failed', async () => {
    const router = new FakeRouter();
    // The paid answer settles, then its body never finishes.
    const stallPaid: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const response = await router.fetch(request);
      if (!request.headers.has('payment-signature') || response.status !== 200) return response;
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([123])) }), {
        status: 200,
        headers: response.headers,
      });
    };
    const { p, call } = timed(router);
    // A funded channel, so the stalled request is the call's own voucher.
    expect((await call(3_500)).status).toBe('decided');
    const route = p.routeFor(BASE);
    const outcome = await requestDecision(
      'tool',
      { query: 'q' },
      { ctx: ctx(), baseUrl: BASE, fetchImpl: stallPaid, timeoutMs: 200, route },
    );
    expect(router.settledFees).toBe(2);
    expect(outcome).toEqual({
      status: 'skipped',
      why: 'deadline_after_payment_sent',
      answered: true,
    });
  });

  it("bounds the body read by the call's deadline once the headers arrive", async () => {
    // A real router socket that sends its headers, then never finishes the body.
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const p = payer(new FakeRouter(), { now: () => Date.now(), fetchImpl: fetch });
      const route = p.routeFor(base);
      const started = Date.now();
      const outcome = await requestDecision(
        'tool',
        { query: 'q' },
        { ctx: ctx(), baseUrl: base, timeoutMs: 200, route },
      );
      expect(outcome.status).not.toBe('decided');
      expect(Date.now() - started).toBeLessThan(DEPOSIT_GATE_TIMEOUT_MS - GATE_TIMEOUT_MS + 1_000);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 4_000);
});

describe('RoutingPayer and the wallet verdict', () => {
  /** One call on its own budget, in real time. */
  async function callWith(p: RoutingPayer, router: FakeRouter, timeoutMs: number) {
    const route = p.routeFor(BASE);
    return requestDecision(
      'tool',
      { query: 'q' },
      { ctx: ctx(), baseUrl: BASE, fetchImpl: router.fetch, timeoutMs, route },
    );
  }

  /** The paid-path requests the router saw since `from`. */
  const paidPathSince = (router: FakeRouter, from: number) =>
    router.log.slice(from).filter((l) => l.startsWith('POST /api/x402-router/route'));

  it('stops waiting for an unlock that never answers at the call deadline', async () => {
    const router = new FakeRouter();
    const getSigner = vi.fn(() => new Promise<EverVerbSigner>(() => undefined));
    const p = payer(router, { now: () => Date.now(), getSigner });
    const started = Date.now();
    expect(unpaidWhy(await callWith(p, router, 300))).toBe('unlock_timeout');
    expect(Date.now() - started).toBeLessThan(300 + 400);
    expect(router.paidRequests()).toBe(0);
    // Still running, so nothing is known yet: never a block.
    expect(p.signVerdict()).toMatchObject({ status: 'unknown', reason: 'not_checked' });
  });

  it('stops waiting for an unlock before the paid call has no time left', async () => {
    const router = new FakeRouter();
    const getSigner = vi.fn(() => new Promise<EverVerbSigner>(() => undefined));
    const p = payer(router, { now: () => Date.now(), getSigner });
    void p.prewarm();
    const started = Date.now();
    const outcome = await callWith(p, router, PAID_CALL_RESERVE_MS + 300);
    expect(skippedWhy(outcome, router)).toBe('unlock_timeout');
    expect(Date.now() - started).toBeLessThan(PAID_CALL_RESERVE_MS + 300);
    expect(getSigner).toHaveBeenCalledTimes(1);
  });

  it('runs one unlock for the prewarm and every call waiting on it', async () => {
    const router = new FakeRouter();
    const getSigner = vi.fn(() => new Promise<EverVerbSigner>(() => undefined));
    const p = payer(router, { now: () => Date.now(), getSigner });
    void p.prewarm();
    const outcomes = await Promise.all([callWith(p, router, 300), callWith(p, router, 300)]);
    expect(outcomes.map(unpaidWhy)).toContain('unlock_timeout');
    expect(getSigner).toHaveBeenCalledTimes(1);
  });

  it('never cancels an unlock the call stopped waiting for, and the next call signs with it (B3)', async () => {
    const router = new FakeRouter();
    let answer!: (signer: EverVerbSigner) => void;
    const getSigner = vi.fn(
      () =>
        new Promise<EverVerbSigner>((resolve) => {
          answer = resolve;
        }),
    );
    // Another process funded the channel, so the call below pays a voucher.
    await callWith(payer(router), router, 3_500);
    const p = payer(router, { now: () => Date.now(), getSigner });
    expect(unpaidWhy(await callWith(p, router, 200))).toBe('unlock_timeout');
    // The person answers the unlock dialog after the call was skipped.
    answer(testSigner(wallet));
    await vi.waitFor(() => expect(p.signVerdict().status).toBe('ready'));
    const next = await callWith(p, router, 3_500);
    expect(next.status).toBe('decided');
    expect(unpaidWhy(next)).toBeUndefined();
    expect(router.settledFees).toBe(2);
    // One unlock in all, handed no abort signal or anything else to cancel it by.
    expect(getSigner).toHaveBeenCalledTimes(1);
    expect(getSigner).toHaveBeenCalledWith();
  });

  it('remembers a definite block: requests continue without unlocking until the wallet changes or a minute passes', async () => {
    const router = new FakeRouter();
    let stamp = '1:1';
    let unlocks = 0;
    const fail = unlockFails('passphrase_wrong');
    const p = payer(router, {
      getSigner: () => ((unlocks += 1), fail()),
      unlockStamp: async () => stamp,
    });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('passphrase_wrong');
    expect(unlocks).toBe(1);

    // Each answer may be free, but another 402 must not retry a blocked unlock.
    let from = router.log.length;
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('passphrase_wrong');
    expect(paidPathSince(router, from)).toEqual(['POST /api/x402-router/route unpaid']);
    expect(unlocks).toBe(1);
    clock += SIGNER_RECHECK_MS - 1;
    from = router.log.length;
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('passphrase_wrong');
    expect(paidPathSince(router, from)).toEqual(['POST /api/x402-router/route unpaid']);
    expect(unlocks).toBe(1);

    // A repair rewrites the sidecar: the next call checks again at once.
    stamp = '1:2';
    from = router.log.length;
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('passphrase_wrong');
    expect(paidPathSince(router, from)).toEqual(['POST /api/x402-router/route unpaid']);
    expect(unlocks).toBe(2);

    // A minute later, too.
    clock += SIGNER_RECHECK_MS;
    from = router.log.length;
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('passphrase_wrong');
    expect(paidPathSince(router, from)).toEqual(['POST /api/x402-router/route unpaid']);
    expect(unlocks).toBe(3);
  });

  it('stops reporting a definite block a minute on, and unlocks again with no call asking', async () => {
    const router = new FakeRouter();
    let created = false;
    const fail = unlockFails('no_wallet');
    const getSigner = vi.fn(() => (created ? Promise.resolve(testSigner(wallet)) : fail()));
    const p = payer(router, { getSigner });
    await p.prewarm();
    expect(p.signVerdict()).toMatchObject({ status: 'blocked', reason: 'no_wallet' });
    // `eververb wallet create` mid-session, and no routing call ever asks for the fee.
    created = true;
    clock += SIGNER_RECHECK_MS - 1;
    expect(p.signVerdict()).toMatchObject({ status: 'blocked', reason: 'no_wallet' });
    clock += 1;
    // Stale: it gates nothing while the unlock it started runs.
    expect(p.signVerdict()).toMatchObject({ status: 'unknown', reason: 'not_checked' });
    await vi.waitFor(() => expect(p.signVerdict()).toEqual({ status: 'ready' }));
    expect(getSigner).toHaveBeenCalledTimes(2);
    expect(router.log).toEqual([]);
  });

  it('unlocks again at once when the wallet changes under a definite block', async () => {
    const router = new FakeRouter();
    let stamp = '1:1';
    let repaired = false;
    const fail = unlockFails('passphrase_wrong');
    const getSigner = vi.fn(() => (repaired ? Promise.resolve(testSigner(wallet)) : fail()));
    const p = payer(router, { getSigner, unlockStamp: async () => stamp });
    await p.prewarm();
    expect(p.signVerdict()).toMatchObject({ status: 'blocked', reason: 'passphrase_wrong' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(getSigner).toHaveBeenCalledTimes(1);
    repaired = true;
    stamp = '1:2';
    p.signVerdict();
    await vi.waitFor(() => expect(p.signVerdict()).toEqual({ status: 'ready' }));
    expect(getSigner).toHaveBeenCalledTimes(2);
  });

  it('asks the server first while this process has seen no 402, even over a known block', async () => {
    const router = new FakeRouter();
    let unlocks = 0;
    const fail = unlockFails('passphrase_missing');
    const p = payer(router, { getSigner: () => ((unlocks += 1), fail()) });
    await p.prewarm();
    expect(p.signVerdict()).toMatchObject({ status: 'blocked', reason: 'passphrase_missing' });
    expect(skippedWhy(await routeOnce(p, router), router)).toBe('passphrase_missing');
    expect(router.log[0]).toBe('POST /api/x402-router/route unpaid');
    // The 402 met the memo: the block skipped the unlock, not the request.
    expect(unlocks).toBe(1);
  });

  it.each<UnlockReason>(['keychain_locked', 'unlock_timeout'])(
    'never short-circuits on %s: every call asks and unlocks again',
    async (reason) => {
      const router = new FakeRouter();
      let unlocks = 0;
      const fail = unlockFails(reason);
      const p = payer(router, { getSigner: () => ((unlocks += 1), fail()) });
      for (let n = 1; n <= 3; n += 1) {
        const from = router.log.length;
        expect(skippedWhy(await routeOnce(p, router), router)).toBe(reason);
        expect(paidPathSince(router, from)).toEqual(['POST /api/x402-router/route unpaid']);
        expect(unlocks).toBe(n);
      }
      expect(p.signVerdict()).toMatchObject({ status: 'unknown', reason });
    },
  );

  it('sets the sign verdict from the prewarm, and reports it with the address', async () => {
    const router = new FakeRouter();
    const seen: PayerObservation[] = [];
    const p = payer(router, { observe: (u) => seen.push(u) });
    expect(p.signVerdict()).toMatchObject({ status: 'unknown', reason: 'not_checked' });
    await p.prewarm();
    expect(p.signVerdict()).toEqual({ status: 'ready' });
    expect(seen).toEqual([{ sign: { status: 'ready' }, address: wallet.address.toLowerCase() }]);
    // Nothing was asked of the server.
    expect(router.log).toEqual([]);
  });

  it('reports each sign and routing verdict once, when it changes', async () => {
    const router = new FakeRouter();
    const seen: PayerObservation[] = [];
    let stamp = '1:1';
    let broken = true;
    const fail = unlockFails('passphrase_wrong');
    const p = payer(router, {
      getSigner: () => (broken ? fail() : Promise.resolve(testSigner(wallet))),
      unlockStamp: async () => stamp,
      observe: (u) => seen.push(u),
    });
    const r = WALLET_REASONS.passphrase_wrong;
    await routeOnce(p, router);
    expect(seen).toEqual([
      { sign: { status: 'blocked', reason: 'passphrase_wrong', detail: r.reason, fix: r.fix } },
      { routing: { status: 'blocked', reason: 'passphrase_wrong', at: clock } },
    ]);
    // A repeat from the memo, and a re-check that says the same: nothing new.
    await routeOnce(p, router);
    clock += SIGNER_RECHECK_MS;
    await routeOnce(p, router);
    expect(seen).toHaveLength(2);

    // Repaired: the wallet signs, and the fee is paid.
    broken = false;
    stamp = '1:2';
    expect((await routeOnce(p, router)).status).toBe('decided');
    expect(seen.slice(2)).toEqual([
      { sign: { status: 'ready' }, address: wallet.address.toLowerCase() },
      { routing: { status: 'ready', at: clock } },
    ]);
    await routeOnce(p, router);
    expect(seen).toHaveLength(4);
  });

  it('reports a money refusal as blocked and a failed payment as unknown, and contention not at all', async () => {
    const low = new FakeRouter();
    const lowSeen: PayerObservation[] = [];
    await routeOnce(payer(low, { walletAtomic: FLOOR - 1n, observe: (u) => lowSeen.push(u) }), low);
    expect(lowSeen.map((u) => u.routing).filter(Boolean)).toEqual([
      { status: 'blocked', reason: 'wallet_low', at: clock },
    ]);

    const greedy = new FakeRouter({ amount: (TEST_POLICY.maxAutoSpendAtomic + 1n).toString() });
    const greedySeen: PayerObservation[] = [];
    await routeOnce(payer(greedy, { observe: (u) => greedySeen.push(u) }), greedy);
    expect(greedySeen.map((u) => u.routing).filter(Boolean)).toEqual([
      { status: 'blocked', reason: 'limit_below_deposit', at: clock },
    ]);

    const failing = new FakeRouter();
    const failingSeen: PayerObservation[] = [];
    const fails = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.has('payment-signature')) return new Response('{}', { status: 502 });
      return failing.fetch(request);
    }) as typeof fetch;
    await requestDecision(
      'tool',
      { query: 'q' },
      {
        ctx: ctx(),
        baseUrl: BASE,
        fetchImpl: fails,
        timeoutMs: 3_500,
        route: payer(failing, { fetchImpl: fails, observe: (u) => failingSeen.push(u) }).routeFor(
          BASE,
        ),
      },
    );
    expect(failingSeen.map((u) => u.routing).filter(Boolean)).toEqual([
      { status: 'unknown', reason: 'payment_failed', at: clock },
    ]);

    const off = new FakeRouter({ paid: false });
    const offSeen: PayerObservation[] = [];
    await routeOnce(payer(off, { observe: (u) => offSeen.push(u) }), off);
    expect(offSeen).toEqual([]);
  });
});
