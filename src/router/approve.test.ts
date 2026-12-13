import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliError } from '../lib/errors';
import { buildPaymentRequired, testAuthorizer, testWalletProvider } from '../lib/read-test-utils';
import { readQuote } from '../lib/spend-quotes';
import { admitQuote, markShortOfFunds, reopenShortQuote, spendSlot } from '../lib/spend-plan';
import type { CommandContext } from '../context';
import { testCtx } from '../context-test-utils';
import {
  claimSpecPayment,
  releaseSpecClaim,
  settleSpecPayment,
  storeChoices,
  storeSpecs,
} from './specs';
import { readPaidRecords } from './paid';
import { agentFixOf } from './wallet-reasons';
import type { Choices, OfferSpec } from './decision';
import { runApproveTool, runRequestTool } from './tool';

/**
 * A CALL OVER THE AUTOMATIC LIMITS, PUT TO THE USER. `request` pays nothing.
 * Where the host offers `approve` (Claude Code's own prompt is the yes), it
 * keeps the call's exact plan as a quote, and `approve({quote, total, what})`
 * runs it once; anywhere else the call is refused with nothing kept. The
 * seller here answers each paid call with an image's bytes.
 */

const ROUTER = 'https://eververb.com';
const ID = '0195f3a1-6c4d-7a2b-9e10-5f6a7b8c9d41';
const PAY_TO = '0xA7f3Ad0E69F61864092FAbBa6Cee00AF6e584689';
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const SPEC: OfferSpec = {
  id: ID,
  capabilityId: 'aispace-hailuo-3-max',
  provider: 'AiSpace (Hailuo 3 Max)',
  output: 'media',
  description: 'Video from a prompt.',
  priceAtomic: '155000',
  priceVaries: false,
  maxAmountAtomic: '155000',
  payTo: PAY_TO,
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  request: {
    method: 'POST',
    url: 'https://x402.aispace.bot/api/v1/video/generate',
    fields: {},
    location: 'body',
  },
  input: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
  pinned: {},
  takes: { max: 5 },
};
const INPUT = { prompt: 'a paper plane over a city skyline' };

let dir: string;
let clock: number;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'router-approve-'));
  // Its own git root: `router.*` resolves from here, never from the suite's cwd.
  await mkdir(join(dir, '.git'));
  await policy({ maxAutoSpend: '250000', sessionBudget: '5000000' });
  await storeSpecs(dir, [SPEC]);
  clock = Date.now();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const policy = (config: Record<string, string>) =>
  writeFile(join(dir, 'config.json'), JSON.stringify(config));

function ctx(isTTY = false): CommandContext {
  return testCtx(dir, { baseUrl: ROUTER, isTTY });
}

/** A manual payment asks first; an automatic one is within policy. */
const authorizer = () => testAuthorizer((req) => (req.mode === 'manual' ? 'confirm' : 'allow'));

/** The seller: a 402 at the spec's price, then the bytes; every call kept. */
function seller(price = SPEC.priceAtomic) {
  const calls: { url: string; paid: boolean; body?: string }[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const paid = new Headers(init?.headers ?? {}).get('payment-signature') !== null;
    calls.push({ url, paid, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.startsWith(ROUTER)) return new Response(null, { status: 204 });
    if (!paid) {
      const challenge = buildPaymentRequired({ amount: price, payTo: PAY_TO });
      return new Response('{}', {
        status: 402,
        headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': challenge.header },
      });
    }
    return new Response(WEBP, { status: 200, headers: { 'content-type': 'image/webp' } });
  }) as typeof fetch;
  const paidCalls = () => calls.filter((call) => call.paid);
  return { fetchImpl, calls, paidCalls };
}

function deps(fetchImpl: typeof fetch, auth = authorizer(), balance = 100_000_000n) {
  return {
    ctx: ctx(),
    cwd: dir,
    authorizer: auth,
    fetchImpl,
    now: () => clock,
    pollTransport: async () => {
      throw new Error('no poll expected');
    },
    mediaTransport: async () => {
      throw new Error('no media download expected');
    },
    payDeps: {
      readBalance: async () => balance,
      fetchImpl,
      provider: testWalletProvider(),
      authorizer: auth,
      destination: { resolveHostname: async () => [{ address: '93.184.216.34', family: 4 }] },
    },
  };
}

/** A call over the limits, quoted: the quote as the agent is handed it. */
async function quoted(
  args: Parameters<typeof runRequestTool>[0],
  fetchImpl: typeof fetch,
): Promise<{ id: string; total: string; what: string }> {
  const result = await runRequestTool(args, { ...deps(fetchImpl), approves: true });
  expect(result.envelope).toMatchObject({
    status: 'needs_approval',
    cost: ['provider price 0 USD'],
  });
  return result.envelope.quote as { id: string; total: string; what: string };
}

describe('a call over the automatic limits', () => {
  it('pays nothing, keeps the exact plan as a quote, and names the one call that asks', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const result = await runRequestTool(
      { id: ID, input: INPUT },
      { ...deps(fetchImpl), approves: true },
    );
    expect(result.isError).toBe(false);
    expect(result.envelope).toMatchObject({
      status: 'needs_approval',
      cost: ['provider price 0 USD'],
      quote: { what: 'one call to AiSpace (Hailuo 3 Max)', total: '$0.155' },
    });
    expect(result.envelope.reason).toBe(
      'One call to AiSpace (Hailuo 3 Max) costs $0.155. That is over the $0.1 this machine pays for one call without asking, so nothing was paid.',
    );
    const { id } = result.envelope.quote as { id: string };
    expect(result.envelope.nextStep).toBe(
      `Call approve({quote: "${id}", total: "$0.155", what: "one call to AiSpace (Hailuo 3 Max)"}): it asks the user and runs only on their yes. Do not suggest changing a setting.`,
    );
    expect(JSON.stringify(result)).not.toContain('config set');
    expect(paidCalls()).toEqual([]);
    const kept = await readQuote(dir, id);
    expect(kept).toMatchObject({
      totalAtomic: '155000',
      payments: [{ amountAtomic: '155000', creator: 'x402.aispace.bot' }],
      call: { kind: 'spec', id: ID, input: INPUT },
    });
    expect(kept!.usedAt).toBeUndefined();
  });

  /** A HOST THAT DOES NOT OFFER `approve` gets the cost and nothing else:
   *  no quote kept, no route to approve, and no limit to raise. */
  it('pays nothing and keeps nothing where the host offers no approve', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const result = await runRequestTool({ id: ID, input: INPUT }, deps(fetchImpl));
    expect(result.isError).toBe(false);
    expect(result.envelope).toMatchObject({
      status: 'needs_approval',
      cost: ['provider price 0 USD'],
      reason:
        'One call to AiSpace (Hailuo 3 Max) costs $0.155. That is over the $0.1 this machine pays for one call without asking, so nothing was paid.',
      nextStep: 'Tell the user what it would cost; nothing was paid.',
    });
    expect(result.envelope).not.toHaveProperty('quote');
    expect(JSON.stringify(result)).not.toMatch(/approve\(|eververb approve|config set/);
    expect(paidCalls()).toEqual([]);
    expect(await readdir(join(dir, 'quotes')).catch(() => [])).toEqual([]);
  });

  it('runs under the limits with no question at all', async () => {
    const { fetchImpl, paidCalls } = seller();
    const result = await runRequestTool({ id: ID, input: INPUT }, deps(fetchImpl));
    expect(result.envelope).toMatchObject({ status: 'fulfilled' });
    expect(paidCalls()).toHaveLength(1);
    expect(await readdir(join(dir, 'quotes')).catch(() => [])).toEqual([]);
  });
});

describe("approve, called through the host's own prompt", () => {
  it("runs exactly the quoted call once, as the user's own payment", async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '100000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT }, fetchImpl);
    const auth = authorizer();
    const result = await runApproveTool(
      { quote: quote.id, total: quote.total, what: quote.what },
      { ...deps(fetchImpl, auth), approves: true },
    );
    expect(result.envelope).toMatchObject({
      status: 'fulfilled',
      cost: ['provider price 0.155 USD'],
    });
    expect(paidCalls()).toHaveLength(1);
    expect(JSON.parse(paidCalls()[0]!.body!)).toEqual(INPUT);
    // Over both limits, and paid: a person agreed to it.
    expect(auth.authorize).toHaveBeenCalledWith(expect.objectContaining({ mode: 'manual' }));
    expect(await readQuote(dir, quote.id)).toMatchObject({ usedAt: expect.any(String) as string });

    // A quote pays once.
    const again = await runApproveTool(
      { quote: quote.id, total: quote.total, what: quote.what },
      { ...deps(fetchImpl), approves: true },
    );
    expect(again.envelope).toMatchObject({ status: 'needs_input' });
    expect(String(again.envelope.reason)).toContain('already ran');
    expect(paidCalls()).toHaveLength(1);
  });

  it('refuses a total or a what that is not the quote, naming the true ones', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT }, fetchImpl);
    for (const echoed of [
      { total: '$0.01', what: quote.what },
      { total: quote.total, what: 'one cheap call' },
    ]) {
      const result = await runApproveTool(
        { quote: quote.id, ...echoed },
        { ...deps(fetchImpl), approves: true },
      );
      expect(result.envelope).toMatchObject({ status: 'needs_input', quote: { total: '$0.155' } });
      expect(String(result.envelope.reason)).toContain(
        'That quote is for one call to AiSpace (Hailuo 3 Max), $0.155 in total',
      );
    }
    // The prompt showed only the id: nobody saw what they said yes to.
    const bare = await runApproveTool({ quote: quote.id }, { ...deps(fetchImpl), approves: true });
    expect(bare.envelope).toMatchObject({ status: 'needs_input' });
    expect(paidCalls()).toEqual([]);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeUndefined();
    // `0.155` is the same total as `$0.155`.
    const plain = await runApproveTool(
      { quote: quote.id, total: '0.155', what: quote.what },
      { ...deps(fetchImpl), approves: true },
    );
    expect(plain.envelope).toMatchObject({ status: 'fulfilled' });
  });

  it('refuses a quote past its ten minutes, and one it never kept', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT }, fetchImpl);
    clock += 10 * 60_000 + 1;
    const late = await runApproveTool(
      { quote: quote.id, total: quote.total, what: quote.what },
      { ...deps(fetchImpl), approves: true },
    );
    expect(late.envelope).toMatchObject({ status: 'needs_input' });
    expect(String(late.envelope.reason)).toContain('expired');
    const unknown = await runApproveTool(
      { quote: 'q_AAAAAAAAAAAA', total: '$1', what: 'x' },
      { ...deps(fetchImpl), approves: true },
    );
    expect(String(unknown.envelope.reason)).toContain('No quote is kept');
    expect(paidCalls()).toEqual([]);
  });

  it('uses an approved quote once without a balance preflight', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT }, fetchImpl);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const low = { ...deps(fetchImpl, authorizer(), 100_000n), approves: true };
    expect((await runApproveTool(args, low)).envelope).toMatchObject({ status: 'fulfilled' });
    expect(paidCalls().length).toBeGreaterThan(0);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
    expect((await runApproveTool(args, low)).envelope).toMatchObject({ status: 'needs_input' });
  });

  it('does not reopen an approved quote after a transmitted payment is rejected', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT }, normal.fetchImpl);
    let signed = 0;
    const rejected = (async (...args: Parameters<typeof fetch>) => {
      if (new Headers(args[1]?.headers).has('payment-signature')) {
        signed += 1;
        return new Response('{}', { status: 402 });
      }
      return normal.fetchImpl(...args);
    }) as typeof fetch;
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const d = { ...deps(rejected), approves: true };
    expect((await runApproveTool(args, d)).envelope.status).toBe('failed');
    expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
    expect((await runApproveTool(args, d)).envelope.status).toBe('needs_input');
    expect(signed).toBe(1);
  });

  /** The seller's facilitator, refusing each signed payment as short of
   *  funds until `funded()` says the wallet was topped up. `claim` is a
   *  payment-response header sent with each refusal. */
  function shortUntilFunded(normal: ReturnType<typeof seller>, deliver = 0, claim?: string) {
    let funded = false;
    let refused = 0;
    let delivered = 0;
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      if (new Headers(args[1]?.headers).has('payment-signature') && !funded) {
        if (delivered < deliver) {
          delivered += 1;
          return normal.fetchImpl(...args);
        }
        refused += 1;
        return new Response(
          JSON.stringify({ error: 'payment_failed', reason: 'insufficient_funds' }),
          {
            status: 402,
            headers: {
              'content-type': 'application/json',
              ...(claim !== undefined ? { 'PAYMENT-RESPONSE': claim } : {}),
            },
          },
        );
      }
      return normal.fetchImpl(...args);
    }) as typeof fetch;
    return { fetchImpl, refused: () => refused, fund: () => (funded = true) };
  }

  /** A SHORT WALLET KEEPS THE PERSON'S YES: the quote stays open, and once
   *  the wallet is funded the same quote runs without a new one. */
  it('leaves an approved quote open when its payment is refused as short of funds', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT }, normal.fetchImpl);
    const short = shortUntilFunded(normal);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const d = { ...deps(short.fetchImpl), approves: true };
    const refused = await runApproveTool(args, d);
    expect(refused.envelope).toMatchObject({ status: 'failed', quote: { id: quote.id } });
    expect(String(refused.envelope.nextStep)).toContain(
      'Ask the person once to add funds; on yes, run `eververb fund 5',
    );
    expect(String(refused.envelope.nextStep)).toContain(`approve({quote: "${quote.id}"`);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeUndefined();
    short.fund();
    expect((await runApproveTool(args, d)).envelope.status).toBe('fulfilled');
    expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
    expect((await runApproveTool(args, d)).envelope.status).toBe('needs_input');
    expect(short.refused()).toBe(1);
  });

  /** A CHARGED PAYMENT KEEPS ITS QUOTE USED. A seller can settle and still
   *  answer 402 insufficient_funds: read as short of funds, the charged slot
   *  reopened the quote, and the same quote could pay the seller again. */
  it('keeps an approved quote used when a payment refused as short of funds was charged', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT }, normal.fetchImpl);
    const short = shortUntilFunded(normal);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const base = deps(short.fetchImpl);
    // The chain shows the authorization used.
    const chainFetch = (async () =>
      new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'1'.padStart(64, '0')}` }),
      )) as typeof fetch;
    const d = { ...base, payDeps: { ...base.payDeps, chainFetch }, approves: true };
    const charged = await runApproveTool(args, d);
    expect(charged.envelope).toMatchObject({ status: 'failed', settlement: 'settled' });
    expect(String(charged.envelope.reason)).toMatch(/^The payment was charged/);
    expect(String(charged.envelope.reason)).not.toContain('eververb fund');
    expect(charged.envelope).not.toHaveProperty('quote');
    expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
    short.fund();
    expect((await runApproveTool(args, d)).envelope.status).toBe('needs_input');
    expect(short.refused()).toBe(1);
  });

  /** A CLAIMED CHARGE KEEPS ITS QUOTE USED TOO. The seller's receipt is not
   *  proof, so the payment stays unknown, but a quote it reopened could pay
   *  the seller a second time for a call it says it already took. */
  it('keeps an approved quote used when the seller claims a charge the chain does not show', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT }, normal.fetchImpl);
    const TX = `0x${'ab'.repeat(32)}`;
    const claim = Buffer.from(JSON.stringify({ success: true, transaction: TX })).toString(
      'base64',
    );
    const short = shortUntilFunded(normal, 0, claim);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const base = deps(short.fetchImpl);
    // The chain shows the authorization unused.
    const chainFetch = (async () =>
      new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.padStart(64, '0')}` }),
      )) as typeof fetch;
    const d = { ...base, payDeps: { ...base.payDeps, chainFetch }, approves: true };
    const claimed = await runApproveTool(args, d);
    expect(claimed.envelope).toMatchObject({ status: 'failed', settlement: 'unknown' });
    expect(String(claimed.envelope.reason)).toContain(`The seller reports a charge (tx ${TX})`);
    expect(String(claimed.envelope.reason)).not.toContain('eververb fund');
    expect(claimed.envelope).not.toHaveProperty('quote');
    expect(await readPaidRecords(dir)).toMatchObject([
      { settlement: 'unknown', reportedTxHash: TX },
    ]);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
    short.fund();
    expect((await runApproveTool(args, d)).envelope.status).toBe('needs_input');
    expect(short.refused()).toBe(1);
  });

  /** WHAT THE MONEY IS FOR: a short quote names its call and price, and the
   *  fund command carries both to the checkout page. */
  it('names the call, its price and the fund command when a quote is short of funds', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    await storeSpecs(dir, [{ ...SPEC, label: 'Hailuo video' }]);
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT }, normal.fetchImpl);
    const short = shortUntilFunded(normal);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const refused = await runApproveTool(args, { ...deps(short.fetchImpl), approves: true });
    const ask =
      'This Hailuo video costs $0.155, more than your EverVerb balance. Ask the person once to add funds; on yes, run `eververb fund 5 --for "Hailuo video" --price 0.155`.';
    expect(refused.envelope.nextStep).toBe(
      `${ask} The quote stays open for its ten minutes: once the funds arrive, call approve({quote: "${quote.id}", total: "$0.155", what: "${quote.what}"}) again.`,
    );
    expect(String(refused.envelope.reason)).toContain(ask);
    expect(String(refused.envelope.reason)).not.toContain('wallet fund');
  });

  /** A COUNT IS ASKED ABOUT ONE TAKE AT A TIME: the fund page shows a price
   *  per call, so the ask names one take at its own price, never the total. */
  it('names one take at its own price when a short count quote reopens', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    await storeSpecs(dir, [
      {
        ...SPEC,
        provider: 'ElevenLabs',
        label: 'ElevenLabs voiceover',
        priceAtomic: '50000',
        maxAmountAtomic: '50000',
      },
    ]);
    const normal = seller('50000');
    const quote = await quoted({ id: ID, input: INPUT, count: 3 }, normal.fetchImpl);
    expect(quote.total).toBe('$0.15');
    const short = shortUntilFunded(normal);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const refused = await runApproveTool(args, { ...deps(short.fetchImpl), approves: true });
    const ask =
      'This ElevenLabs voiceover costs $0.05, more than your EverVerb balance. Ask the person once to add funds; on yes, run `eververb fund 5 --for "ElevenLabs voiceover" --price 0.05`.';
    expect(refused.envelope.nextStep).toBe(
      `${ask} The quote stays open for its ten minutes: once the funds arrive, call approve({quote: "${quote.id}", total: "$0.15", what: "${quote.what}"}) again.`,
    );
    const takes = refused.envelope.results as { reason: string }[];
    expect(takes).toHaveLength(3);
    for (const take of takes) expect(take.reason).toContain(ask);
    expect(JSON.stringify(refused.envelope)).not.toContain('--price 0.15');
  });

  it('reruns every take of a reopened count once the wallet is funded', async () => {
    await policy({ maxAutoSpend: '250000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT, count: 2 }, normal.fetchImpl);
    const short = shortUntilFunded(normal);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const d = { ...deps(short.fetchImpl), approves: true };
    expect((await runApproveTool(args, d)).envelope).toMatchObject({ quote: { id: quote.id } });
    expect(short.refused()).toBe(2);
    short.fund();
    expect((await runApproveTool(args, d)).envelope).toMatchObject({
      status: 'fulfilled',
      count: 2,
    });
    expect(normal.paidCalls()).toHaveLength(2);
  });

  it('keeps a short quote closed through claim cleanup, then admits only one overlapping retry', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT }, normal.fetchImpl);
    const admitted = await admitQuote(dir, quote.id, { now: () => clock });
    if (!('admitted' in admitted)) throw new Error('quote must admit its first run');
    const slot = admitted.admitted[0]!;
    expect(spendSlot(slot, BigInt(SPEC.priceAtomic))).toBeNull();
    markShortOfFunds(slot);
    expect(await claimSpecPayment(dir, ID)).toBeNull();
    const owner = await settleSpecPayment(dir, ID, { amountAtomic: 0n, signed: true });
    expect(owner).toBeDefined();

    let startCleanup!: () => void;
    const cleaning = new Promise<void>((resolve) => {
      startCleanup = resolve;
    });
    let finishCleanup!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const opts = {
      now: () => clock,
      releaseClaims: async () => {
        startCleanup();
        await blocked;
        await releaseSpecClaim(dir, ID, owner!);
      },
    };
    const reopening = reopenShortQuote(dir, quote.id, admitted.admitted, opts);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const d = { ...deps(normal.fetchImpl), approves: true };
    try {
      await Promise.race([cleaning, reopening]);
      expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
      expect((await runApproveTool(args, d)).envelope.status).toBe('needs_input');
      expect(normal.paidCalls()).toHaveLength(0);
    } finally {
      finishCleanup();
      await reopening;
    }
    expect((await readQuote(dir, quote.id))!.usedAt).toBeUndefined();
    const retries = await Promise.all([runApproveTool(args, d), runApproveTool(args, d)]);
    expect(retries.map((result) => result.envelope.status).sort()).toEqual([
      'fulfilled',
      'needs_input',
    ]);
    expect(normal.paidCalls()).toHaveLength(1);
  });

  /** A REOPEN FREES ONLY THE CLAIMS ITS OWN SHORT PAYMENTS WROTE. One option
   *  fails before signing and drops its claim; another session claims and
   *  pays that offer while the other option waits on its low-funds refusal.
   *  The reopen leaves that newer claim alone, so the offer cannot pay twice. */
  it("keeps another session's newer claim when a short choice set reopens", async () => {
    const other: OfferSpec = {
      ...SPEC,
      id: '0195f3a1-6c4d-7a2b-9e10-5f6a7b8c9d42',
      capabilityId: 'aispace-other-video',
      provider: 'AiSpace (Other)',
      request: { ...SPEC.request, url: 'https://x402.aispace.bot/api/v1/video/other' },
    };
    const choices: Choices = {
      group: 'video',
      default: 'hailuo',
      input: ['prompt'],
      options: [
        { key: 'hailuo', label: 'Hailuo 3 Max', strength: 'Cinematic.', id: SPEC.id },
        { key: 'other', label: 'Other', strength: 'Cheap.', id: other.id },
      ],
      all: { totalAtomic: '310000' },
    };
    await storeSpecs(dir, [SPEC, other]);
    await storeChoices(dir, SPEC.id, { choices, hint: 'Pick one, or all.' });
    const normal = seller();
    const quote = await quoted({ id: SPEC.id, choice: 'all', input: INPUT }, normal.fetchImpl);
    let newer = false;
    const racing = (async (...args: Parameters<typeof fetch>) => {
      const url = String(args[0]);
      const signed = new Headers(args[1]?.headers).has('payment-signature');
      if (url === other.request.url) return new Response('down', { status: 500 });
      if (signed) {
        // Another session takes the offer the moment its claim is free.
        for (let tries = 0; tries < 1_000 && !newer; tries += 1) {
          if ((await claimSpecPayment(dir, other.id)) === null) {
            await settleSpecPayment(dir, other.id, { amountAtomic: 155_000n, signed: true });
            newer = true;
          } else {
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
        return new Response(
          JSON.stringify({ error: 'payment_failed', reason: 'insufficient_funds' }),
          {
            status: 402,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return normal.fetchImpl(...args);
    }) as typeof fetch;
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const result = await runApproveTool(args, { ...deps(racing), approves: true });
    expect(newer).toBe(true);
    expect(result.envelope).toMatchObject({ quote: { id: quote.id } });
    expect((await readQuote(dir, quote.id))!.usedAt).toBeUndefined();
    expect(await claimSpecPayment(dir, other.id)).toMatchObject({ state: 'paid' });
    // This run's own short payment is freed for the rerun.
    expect(await claimSpecPayment(dir, SPEC.id)).toBeNull();
  });

  /** A plan that paid one payment and was short for the next is never run
   *  again: a second run would pay the first again. */
  it('keeps a quote used when one payment delivered and the next was short', async () => {
    await policy({ maxAutoSpend: '250000', sessionBudget: '5000000' });
    const normal = seller();
    const quote = await quoted({ id: ID, input: INPUT, count: 2 }, normal.fetchImpl);
    const short = shortUntilFunded(normal, 1);
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const result = await runApproveTool(args, { ...deps(short.fetchImpl), approves: true });
    expect(result.envelope).not.toHaveProperty('quote');
    expect(short.refused()).toBe(1);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeDefined();
  });

  /** THE WALLET OPENS BEFORE THE QUOTE IS USED UP: a saved passphrase that
   *  is gone stops the yes with nothing paid, and the same quote runs once the
   *  person has repaired it. */
  it('a wallet that will not open leaves the quote for a second yes', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT }, fetchImpl);
    const locked = new CliError('PROVIDER_ERROR', 'The wallet passphrase could not be reached.', {
      fix: 'Run `eververb wallet repair`.',
      details: { unlock: { reason: 'passphrase_missing' } },
    });
    const base = deps(fetchImpl);
    const lockedDeps = {
      ...base,
      payDeps: {
        ...base.payDeps,
        provider: {
          ...testWalletProvider(),
          getSigner: async () => {
            throw locked;
          },
        },
      },
      approves: true,
    };
    const args = { quote: quote.id, total: quote.total, what: quote.what };
    const failed = await runApproveTool(args, lockedDeps);
    expect(failed.envelope).toMatchObject({ status: 'failed' });
    const reason = String(failed.envelope.reason);
    expect(reason).toContain((await readQuote(dir, quote.id))!.sentence);
    expect(reason).toContain(agentFixOf(locked));
    expect(reason).toContain('No payment was signed.');
    expect(paidCalls()).toEqual([]);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeUndefined();

    // Repaired: the same quote runs, once.
    const paid = await runApproveTool(args, { ...deps(fetchImpl), approves: true });
    expect(paid.envelope).toMatchObject({ status: 'fulfilled' });
    expect(paidCalls()).toHaveLength(1);
    const again = await runApproveTool(args, { ...deps(fetchImpl), approves: true });
    expect(String(again.envelope.reason)).toContain('already ran');
    expect(paidCalls()).toHaveLength(1);
  });

  it('lets an error that is not a CliError from opening the wallet propagate', async () => {
    await policy({ maxAutoSpend: '100000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT }, fetchImpl);
    const base = deps(fetchImpl);
    const broken = {
      ...base,
      payDeps: {
        ...base.payDeps,
        provider: {
          ...testWalletProvider(),
          getSigner: async () => {
            throw new TypeError('boom');
          },
        },
      },
      approves: true,
    };
    await expect(
      runApproveTool({ quote: quote.id, total: quote.total, what: quote.what }, broken),
    ).rejects.toThrow('boom');
    expect(paidCalls()).toEqual([]);
    expect((await readQuote(dir, quote.id))!.usedAt).toBeUndefined();
  });
});

describe('approve runs every kind of plan', () => {
  it('runs a count whose total was over the per-call limit, take by take', async () => {
    await policy({ maxAutoSpend: '250000', sessionBudget: '5000000' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: ID, input: INPUT, count: 5 }, fetchImpl);
    expect(quote).toMatchObject({ what: '5 takes of AiSpace (Hailuo 3 Max)', total: '$0.775' });
    const kept = await readQuote(dir, quote.id);
    expect(kept!.sentence).toBe(
      '5 takes of AiSpace (Hailuo 3 Max) cost $0.775 in total ($0.155 each).',
    );
    const result = await runApproveTool(
      { quote: quote.id, total: quote.total, what: quote.what },
      { ...deps(fetchImpl), approves: true },
    );
    expect(result.envelope).toMatchObject({
      status: 'fulfilled',
      count: 5,
      cost: ['provider price 0.775 USD'],
    });
    expect(paidCalls()).toHaveLength(5);
  });

  it('runs a choice set quoted over the limit, each option at its quote', async () => {
    const other: OfferSpec = {
      ...SPEC,
      id: '0195f3a1-6c4d-7a2b-9e10-5f6a7b8c9d42',
      capabilityId: 'aispace-other-video',
      provider: 'AiSpace (Other)',
    };
    const choices: Choices = {
      group: 'video',
      default: 'hailuo',
      input: ['prompt'],
      options: [
        { key: 'hailuo', label: 'Hailuo 3 Max', strength: 'Cinematic.', id: SPEC.id },
        { key: 'other', label: 'Other', strength: 'Cheap.', id: other.id },
      ],
      all: { totalAtomic: '310000' },
    };
    await storeSpecs(dir, [SPEC, other]);
    await storeChoices(dir, SPEC.id, { choices, hint: 'Pick one, or all.' });
    const { fetchImpl, paidCalls } = seller();
    const quote = await quoted({ id: SPEC.id, choice: 'all', input: INPUT }, fetchImpl);
    expect(quote).toMatchObject({ what: '2 choices (Hailuo 3 Max, Other)', total: '$0.31' });
    const result = await runApproveTool(
      { quote: quote.id, total: quote.total, what: quote.what },
      { ...deps(fetchImpl), approves: true },
    );
    expect(result.envelope).toMatchObject({
      status: 'fulfilled',
      choice: 'all',
      cost: ['provider price 0.31 USD'],
    });
    expect(paidCalls()).toHaveLength(2);
  });
});
