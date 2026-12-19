import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { USDC_ADDRESS } from '../lib/usdc';
import { readSpendSummary, spentOf } from '../lib/spend-ledger';
import { spendLedgerPath } from '../lib/paths';
import {
  createLocalSpendAuthorizer,
  releaseUnchargedExposure,
  type SpendAuthorizer,
} from '../lib/wallet/spend';
import {
  BatchSeller,
  ChannelDepositRefused,
  channelDirectory,
  neonVoucherKey,
  PayeeMismatch,
  type SellerTerms,
  VoucherSpend,
} from './neon-seller';
import { depositAdmitter } from './neon-transport';

/** The row's terms for the seller stub below. */
const PAYEE = '0x6Be3A763E0FAddAa2f2FCBbaFf60f1A91d49227A';
const TERMS: SellerTerms = {
  url: 'https://seller.example/chat',
  payTo: PAYEE,
  network: 'eip155:8453',
  asset: USDC_ADDRESS,
  scheme: 'batch-settlement',
};

let dir: string;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** The seller as a stub: a 402 for the unpaid request, then a reply that names its charge. */
function seller(cost: string | undefined, payTo = PAYEE, amount = '42521') {
  const paid: Headers[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Request(input, init).headers;
    if (!headers.has('payment-signature'))
      return new Response('{}', {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader({
            x402Version: 2,
            error: 'payment required',
            resource: {
              url: TERMS.url,
              description: '',
              mimeType: 'application/json',
            },
            accepts: [
              {
                scheme: 'batch-settlement',
                network: 'eip155:8453',
                amount,
                asset: USDC_ADDRESS,
                payTo,
                maxTimeoutSeconds: 330,
                extra: {
                  name: 'USD Coin',
                  version: '2',
                  receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
                  withdrawDelay: 900,
                },
              },
            ],
          }),
        },
      });
    paid.push(headers);
    return new Response('{"choices":[]}', {
      status: 200,
      headers: cost === undefined ? {} : { 'x-request-cost-atomic': cost },
    });
  };
  return { fetchImpl, paid };
}

it('commits a batch call to the same ledger `eververb status` and the next authorization read', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const authorizer = createLocalSpendAuthorizer({
    dir,
    policy: {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    },
  });
  const { fetchImpl, paid } = seller('7321');
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    authorizer,
    requestKey: 'call-1',
    fetchImpl,
  });
  const answer = await batch.post('{}', new AbortController().signal, 1_000_000n);
  expect(answer).toMatchObject({ status: 200, costAtomic: 7321n, ceilingAtomic: 42521n });
  // What a timed withdrawal needs of the channel is kept from the seller's 402, so that recovery
  // never has to ask the seller again.
  expect(answer.channel).toEqual({
    payer: account.address,
    receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
    withdrawDelay: 900,
  });
  expect(paid).toHaveLength(1);
  expect(batch.transmitted).toBe(true);
  // What `eververb status` reads (`readSpendSummary`): the window now holds the real charge.
  const summary = await readSpendSummary(dir);
  expect(summary?.committedAtomic).toBe('7321');
  expect(summary?.reservations).toEqual([]);
});

it('counts a call whose voucher was sent but failed at its ceiling, and the next call sees it', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const authorizer = createLocalSpendAuthorizer({
    dir,
    policy: { maxAutoSpendAtomic: 1_000_000n, sessionBudgetAtomic: 60_000n, allowlistCreators: [] },
  });
  // No charge header: the seller never said what it took.
  const { fetchImpl } = seller(undefined);
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    authorizer,
    requestKey: 'call-1',
    fetchImpl,
  });
  await batch.post('{}', new AbortController().signal, 1_000_000n);
  expect((await readSpendSummary(dir))?.committedAtomic).toBe('42521');
  // The authorizer that admits the next call reads the same window: 42,521 of 60,000 is spent.
  const next = await authorizer.authorize({ amountAtomic: 42_521n, creator: 'seller.example' });
  expect(next.decision).not.toBe('allow');
});

// Failure caught: a seller that names another payee in its live 402 than the row names would be
// paid by the first voucher. Nothing is signed, and the failure says so.
it('signs nothing and sends no voucher when the live 402 names another payee than the row', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const authorizer = createLocalSpendAuthorizer({
    dir,
    policy: {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    },
  });
  const signed: unknown[] = [];
  const { fetchImpl, paid } = seller('7321', '0x00000000000000000000000000000000DeaDBeef');
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: {
      getSigner: async () => ({
        address: account.address,
        signTypedData: async (message: never) => {
          signed.push(message);
          return account.signTypedData(message);
        },
      }),
    } as never,
    admit: async () => undefined,
    authorizer,
    requestKey: 'call-1',
    fetchImpl,
  });
  await expect(batch.post('{}', new AbortController().signal, 1_000_000n)).rejects.toBeInstanceOf(
    PayeeMismatch,
  );
  expect(signed).toHaveLength(0);
  expect(paid).toHaveLength(0);
  expect(batch.transmitted).toBe(false);
  // Nothing was committed or left reserved.
  const summary = await readSpendSummary(dir);
  expect(summary?.committedAtomic ?? '0').toBe('0');
  expect(summary?.reservations ?? []).toEqual([]);
});

it('keeps each seller and payee in a channel store of its own', () => {
  const here = channelDirectory('/data', TERMS);
  expect(channelDirectory('/data', { ...TERMS, payTo: PAYEE.toLowerCase() })).toBe(here);
  expect(
    channelDirectory('/data', { ...TERMS, payTo: '0x00000000000000000000000000000000000000aa' }),
  ).not.toBe(here);
  expect(channelDirectory('/data', { ...TERMS, url: 'https://other.example/chat' })).not.toBe(here);
});

// Failure caught: the reservation was released and the charge recorded in two writes, so another
// automatic payment could take the room between them, and a failed write after the release was
// swallowed.
it('replaces the reservation with the settled charge in one ledger update, and never swallows a failed write', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const real = createLocalSpendAuthorizer({
    dir,
    policy: {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    },
  });
  const calls: string[] = [];
  const authorizer = {
    ...real,
    authorize: real.authorize,
    release: async (id: string | undefined) => {
      calls.push('release');
      return real.release(id);
    },
    commit: async (...args: Parameters<typeof real.commit>) => {
      calls.push('commit');
      return real.commit(...args);
    },
  };
  const { fetchImpl } = seller('7321');
  const make = (auth: typeof authorizer) =>
    new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      authorizer: auth,
      requestKey: 'call-1',
      fetchImpl,
    });
  await make(authorizer).post('{}', new AbortController().signal, 1_000_000n);
  expect(calls).toEqual(['commit']);
  // A ledger that cannot be written fails the call loudly: nothing is swallowed.
  const broken = {
    ...authorizer,
    commit: async () => {
      throw new Error('disk full');
    },
  };
  await expect(make(broken).post('{}', new AbortController().signal, 1_000_000n)).rejects.toThrow(
    'disk full',
  );
});

// Failure caught by review: the provider request used plain `fetch`, which resolves the name again
// on its own, so a catalog URL that named a private address got the worker's prompt. With no stand-in
// for the network the request goes through the pinned fetch, and a private address is refused before
// anything is signed or sent, for the call and for the refund.
it('refuses a seller whose name resolves to a private address, before anything is signed or sent', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const signed: unknown[] = [];
  const transport = vi.fn();
  const make = () =>
    new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: {
        getSigner: async () => ({
          address: account.address,
          signTypedData: async (message: never) => {
            signed.push(message);
            return account.signTypedData(message);
          },
        }),
      } as never,
      admit: async () => undefined,
      requestKey: 'call-1',
      destination: { resolveHostname: async () => [{ address: '10.0.0.5', family: 4 }] },
      pinnedTransport: transport,
    });
  const batch = make();
  await expect(
    batch.post('{"prompt":"private"}', new AbortController().signal, 1_000_000n),
  ).rejects.toThrow(/private|network address/i);
  expect(batch.transmitted).toBe(false);
  await expect(make().refund(new AbortController().signal)).rejects.toThrow(
    /private|network address/i,
  );
  expect(transport).not.toHaveBeenCalled();
  expect(signed).toHaveLength(0);
});

// Failure caught by review: nothing held the seller's live quote to the room the job has left, so
// removing the bound left every test green. A quote above the room signs nothing and sends nothing.
it('signs nothing when the seller quotes more than the room the job has left', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const signed: unknown[] = [];
  const { fetchImpl, paid } = seller('7321');
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: {
      getSigner: async () => ({
        address: account.address,
        signTypedData: async (message: never) => {
          signed.push(message);
          return account.signTypedData(message);
        },
      }),
    } as never,
    admit: async () => undefined,
    requestKey: 'call-1',
    fetchImpl,
  });
  // The stub's 402 quotes 42,521; the room is 40,000.
  await expect(batch.post('{}', new AbortController().signal, 40_000n)).rejects.toThrow();
  expect(signed).toHaveLength(0);
  expect(paid).toHaveLength(0);
  expect(batch.transmitted).toBe(false);
  // The same quote at exactly the room goes through.
  const fits = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    requestKey: 'call-2',
    fetchImpl: seller('7321').fetchImpl,
  });
  await expect(fits.post('{}', new AbortController().signal, 42_521n)).resolves.toMatchObject({
    status: 200,
    ceilingAtomic: 42521n,
  });
});

// Failure caught by review: the bound on a refund reached only signing, so a seller that did not
// answer held a finished job's result behind its refund. The signal now reaches the request.
it('ends a refund whose seller never answers when its signal aborts', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const seen: (AbortSignal | undefined)[] = [];
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      seen.push(init?.signal ?? undefined);
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    fetchImpl: hanging,
  });
  const stop = new AbortController();
  const refund = batch.refund(stop.signal).then(
    () => 'answered',
    (error: unknown) => String(error),
  );
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]).toBeDefined();
  stop.abort();
  expect(await refund).toContain('aborted');
});

// Failure caught by review: the payment wrapper posts the whole request to learn the seller's
// terms, so a first call the person's limits then refused had already sent its draft. The unpaid
// request now carries a placeholder of the same size and nothing of the prompt, and the draft goes
// only with a payment that passed the limits.
describe('what the seller quotes and accepts', () => {
  const PROMPT = 'SECRET-DRAFT-TEXT-THAT-MUST-NOT-LEAK';
  const body = JSON.stringify({
    model: 'test/model',
    max_tokens: 1000,
    messages: [{ role: 'user', content: PROMPT }],
  });
  /**
   * The seller stub, as the real one behaves (x402inference.com, read with unpaid requests): the
   * ceiling it quotes is priced from the request's own content, and a payment is accepted only
   * where its `accepted.amount` equals the price of the body that carries it. Any other payment
   * is answered 402 "payment was not accepted", as x402's server does (`accepted` is compared with
   * the offer field by field, the amount included).
   */
  const priceOf = (text: string) =>
    String(
      40_000 +
        Buffer.byteLength(text) +
        // Content counts, not only size: a body of filler is never priced like the draft.
        [...text].reduce((sum, char) => sum + (char.charCodeAt(0) % 7), 0),
    );
  function recording(paidStatus = 200, hold?: Promise<void>) {
    const unpaid: string[] = [];
    const paid: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input.clone() : new Request(input, init);
      const text = await request.clone().text();
      const signature = request.headers.get('payment-signature');
      if (signature) {
        paid.push(text);
        await hold;
        const accepted = decodePaymentSignatureHeader(signature).accepted as { amount: string };
        if (accepted.amount !== priceOf(text))
          return new Response(
            JSON.stringify({ error: { message: 'payment was not accepted: Payment required.' } }),
            { status: 402 },
          );
        return new Response(paidStatus === 200 ? '{"choices":[]}' : 'down', {
          status: paidStatus,
          headers: paidStatus === 200 ? { 'x-request-cost-atomic': '7321' } : {},
        });
      }
      unpaid.push(text);
      return seller('7321', PAYEE, priceOf(text)).fetchImpl(input, init);
    };
    return { fetchImpl, unpaid, paid };
  }
  const payer = async () => {
    dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
    return privateKeyToAccount(generatePrivateKey());
  };

  // Failure caught by the live check at ef6ae364: the unpaid request carried filler of the draft's
  // size, so the seller quoted the filler's price. A payment is accepted only for the price of the
  // body that carries it, so the real draft was refused (402) and the call failed with its voucher
  // sent. The request that is quoted is the request that is paid.
  it('quotes the real request and pays for it, so the seller accepts the payment', async () => {
    const account = await payer();
    const { fetchImpl, unpaid, paid } = recording();
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      fetchImpl,
    });
    const answer = await batch.post(body, new AbortController().signal, 1_000_000n);
    expect(answer.status).toBe(200);
    expect(unpaid).toEqual([body]);
    expect(paid).toEqual([body]);
    expect(answer.ceilingAtomic).toBe(BigInt(priceOf(body)));
  });

  it('sends no payment where the limits refuse it, and releases what it held', async () => {
    const account = await payer();
    const { fetchImpl, paid } = recording();
    const authorizer = createLocalSpendAuthorizer({
      dir,
      policy: {
        maxAutoSpendAtomic: 1_000n,
        sessionBudgetAtomic: 5_000_000n,
        allowlistCreators: [],
      },
    });
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      authorizer,
      fetchImpl,
    });
    await expect(batch.post(body, new AbortController().signal, 1_000_000n)).rejects.toThrow();
    expect(paid).toHaveLength(0);
    expect(batch.transmitted).toBe(false);
    expect(
      spentOf(
        (await readSpendSummary(dir)) ?? ({ committedAtomic: '0', reservations: [] } as never),
      ),
    ).toBe(0n);
  });

  // Failure caught by a live run: a deposit the limits refused was thrown inside the SDK's payment
  // wrapper, which keeps only the text of what a hook throws, so the worker could not tell it from a
  // transient failure, tried the same refused deposit six times and ended the job as an uncertain
  // model call. The typed refusal is thrown again as it was, with nothing sent or held.
  it('throws the limits refusal of a deposit as it was, with nothing sent and nothing held', async () => {
    const account = await payer();
    const { fetchImpl, paid, unpaid } = recording();
    const authorizer = createLocalSpendAuthorizer({
      dir,
      policy: {
        maxAutoSpendAtomic: 1_000_000n,
        sessionBudgetAtomic: 5_000_000n,
        allowlistCreators: [],
      },
    });
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => 10_000n,
      authorizer,
      fetchImpl,
    });
    const failure = await batch
      .post(body, new AbortController().signal, 1_000_000n)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChannelDepositRefused);
    expect((failure as Error).message).toMatch(/spend limits admit a deposit of \$0\.01 at most/);
    expect(unpaid).toHaveLength(1);
    expect(paid).toHaveLength(0);
    expect(batch.transmitted).toBe(false);
    expect(
      spentOf(
        (await readSpendSummary(dir)) ?? ({ committedAtomic: '0', reservations: [] } as never),
      ),
    ).toBe(0n);
  });

  // Failure caught by a live run: the call's ceiling is reserved in the day's ledger before its
  // deposit is sized, and the deposit was then met by the limits with that reservation counted too,
  // so one call needed twice its quote of free budget (402,197 free, a 322,900 deposit, and the
  // limits "admitted" 79,300). The deposit is the money that backs the ceiling: it is counted once.
  it('needs room for what one call can cost once, not for its ceiling and its deposit', async () => {
    const account = await payer();
    const { fetchImpl, paid } = recording();
    const ceiling = BigInt(priceOf(body));
    const policy = {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    };
    const authorizer = createLocalSpendAuthorizer({ dir, policy });
    // Free budget: the ceiling and 30,000 more, which is less than twice the ceiling.
    const free = ceiling + 30_000n;
    await authorizer.commit(undefined, 5_000_000n - free, { mode: 'automatic' });
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: depositAdmitter({ dataDir: dir, policy, creator: 'seller.example' }),
      authorizer,
      fetchImpl,
    });
    const answer = await batch.post(body, new AbortController().signal, 1_000_000n);
    expect(answer.status).toBe(200);
    expect(paid).toHaveLength(1);
    // The deposit is sized down to what the limits admit for this one call, no further.
    expect(answer.depositedAtomic).toBe(free);
  });

  // A status from the party that holds the signature is not proof that it cannot use what was
  // signed. What a first paid request signs: a deposit authorization (ERC-3009, from the payer to the
  // deposit collector, valid until `validBefore`, one nonce) and a voucher (a claim up to an amount on
  // the channel, with no expiry, claimable only against a deposit in the channel). After a 402 both
  // stay counted; the deposit authorization is what a chain read can prove unused once it expired.
  it('keeps a signed payment counted after a 402, and releases it only on the chain proof, never before', async () => {
    const account = await payer();
    const { fetchImpl } = recording();
    const refusing: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input.clone() : new Request(input, init);
      if (request.headers.has('payment-signature'))
        return new Response('{"error":{"message":"payment was not accepted"}}', { status: 402 });
      return fetchImpl(input, init);
    };
    const ceiling = BigInt(priceOf(body));
    // A day's budget with room for one call's ceiling and not for two.
    const authorizer = () =>
      createLocalSpendAuthorizer({
        dir,
        policy: {
          maxAutoSpendAtomic: 1_000_000n,
          sessionBudgetAtomic: ceiling + ceiling / 2n,
          allowlistCreators: [],
        },
      });
    const make = (key: string) =>
      new BatchSeller({
        dataDir: dir,
        terms: TERMS,
        provider: { getSigner: async () => account } as never,
        admit: async () => undefined,
        authorizer: authorizer(),
        requestKey: key,
        fetchImpl: refusing,
      });
    const first = make('first');
    const answer = await first.post(body, new AbortController().signal, 1_000_000n);
    expect(answer.status).toBe(402);
    // The payment left, so the amount stays counted, keyed by the deposit authorization's nonce.
    const nonce = first.signed?.nonce;
    expect(nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(first.signed).toMatchObject({ from: account.address, onlyThroughDeposit: true });
    expect(Number(first.signed!.validBefore) * 1000).toBeGreaterThan(Date.now());
    expect(spentOf((await readSpendSummary(dir))!)).toBe(ceiling);
    // A later call cannot use that room before the proof.
    await expect(
      make('second').post(body, new AbortController().signal, 1_000_000n),
    ).rejects.toThrow();
    // The proof is what `eververb payments reconcile` has after the expiry: the token says the
    // authorization was never used. Only then is exactly that amount released, once.
    expect(await releaseUnchargedExposure(dir, nonce!)).toBe(ceiling);
    expect(spentOf((await readSpendSummary(dir))!)).toBe(0n);
    expect(await releaseUnchargedExposure(dir, nonce!)).toBe(0n);
    expect((await make('third').post(body, new AbortController().signal, 1_000_000n)).status).toBe(
      402,
    );
  });

  // Failure caught by review (money): an approval made every later call of the job pay past the
  // limits. It follows the tool payer: a quote's yes pays ONE payment over the per-call limit or the
  // day's budget as an approved payment (the allowlist still applies), spent once; the next call goes
  // back to the normal checks, and concurrent calls cannot spend the same approval twice.
  describe('a payment the person approved past a limit', () => {
    const CEILING = BigInt(priceOf(body)); // what the seller stub's 402 asks for
    let account: Awaited<ReturnType<typeof payer>>;
    function setup(budget: bigint | null, approved = 1_000_000n) {
      const left = { value: approved };
      const restored: bigint[] = [];
      // A barrier on the decision itself: it opens when two payments have asked for the approval,
      // and the payment that won is held at the seller until then, so the second asked while the
      // first was still pending and not yet charged.
      let asking = 0;
      let bothAsked!: () => void;
      const bothHaveAsked = new Promise<void>((resolve) => (bothAsked = resolve));
      const approval = () => ({
        leftAtomic: left.value,
        consume: async (amount: bigint) => {
          asking += 1;
          if (asking === 2) bothAsked();
          if (amount > left.value) return false;
          left.value -= amount;
          return true;
        },
        restore: async (amount: bigint) => {
          left.value += amount;
          restored.push(amount);
        },
      });
      const call = async (key: string, withApproval = true, hold?: Promise<void>) => {
        const { fetchImpl, paid } = recording(200, hold);
        const batch = new BatchSeller({
          dataDir: dir,
          terms: TERMS,
          provider: { getSigner: async () => account } as never,
          admit: async () => undefined,
          authorizer: createLocalSpendAuthorizer({
            dir,
            policy: {
              maxAutoSpendAtomic: 1_000n,
              sessionBudgetAtomic: budget,
              allowlistCreators: [],
            },
          }),
          requestKey: key,
          ...(withApproval ? { approval: approval() } : {}),
          fetchImpl,
        });
        return batch
          .post(body, new AbortController().signal, 1_000_000n)
          .then(() => ({ outcome: 'paid', paid: paid.length }))
          .catch(() => ({ outcome: 'refused', paid: paid.length }));
      };
      return { left, restored, call, bothHaveAsked };
    }

    it('passes the per-call limit once, and the next call goes back to the limit', async () => {
      account = await payer();
      const t = setup(null);
      expect(await t.call('a', false)).toEqual({ outcome: 'refused', paid: 0 });
      expect(await t.call('b')).toEqual({ outcome: 'paid', paid: 1 });
      expect(t.left.value).toBe(1_000_000n - CEILING);
      // A later call with nothing left of the approval goes back to the normal check.
      t.left.value = 0n;
      expect(await t.call('c')).toEqual({ outcome: 'refused', paid: 0 });
    });

    it('passes a tight day budget once, as the tool payer does, and asks again for the next call', async () => {
      account = await payer();
      // Room for no call at all: the day's budget is below one call's ceiling.
      const t = setup(30_000n, CEILING);
      expect(await t.call('first')).toEqual({ outcome: 'paid', paid: 1 });
      // Approved spend is recorded in the ledger's total, beside the automatic budget (the tool
      // payer's own rule), and the approval is gone: the second call is refused.
      expect(spentOf((await readSpendSummary(dir))!)).toBe(0n);
      expect(await t.call('second')).toEqual({ outcome: 'refused', paid: 0 });
      expect(t.left.value).toBe(0n);
    });

    it('spends one approval once when two calls run together', async () => {
      account = await payer();
      const t = setup(30_000n, CEILING);
      const running = Promise.all([
        t.call('one', true, t.bothHaveAsked),
        t.call('two', true, t.bothHaveAsked),
      ]);
      const outcomes = await running;
      expect(outcomes.filter(({ outcome }) => outcome === 'paid')).toHaveLength(1);
      expect(outcomes.reduce((sum, { paid }) => sum + paid, 0)).toBe(1);
    });

    it('gives the approval back when the allowlist still refuses the payment', async () => {
      account = await payer();
      const left = { value: 1_000_000n };
      const restored: bigint[] = [];
      const { fetchImpl, paid } = recording();
      const batch = new BatchSeller({
        dataDir: dir,
        terms: TERMS,
        provider: { getSigner: async () => account } as never,
        admit: async () => undefined,
        authorizer: createLocalSpendAuthorizer({
          dir,
          policy: {
            maxAutoSpendAtomic: 1_000n,
            sessionBudgetAtomic: null,
            allowlistCreators: ['somebody.else'],
          },
        }),
        approval: {
          leftAtomic: left.value,
          consume: async (amount) => {
            left.value -= amount;
            return true;
          },
          restore: async (amount) => {
            left.value += amount;
            restored.push(amount);
          },
        },
        fetchImpl,
      });
      await expect(batch.post(body, new AbortController().signal, 1_000_000n)).rejects.toThrow();
      expect(paid).toHaveLength(0);
      expect(left.value).toBe(1_000_000n);
    });
  });

  // The terms are the server's row, saved with the job: changing them changes where the request
  // goes and whom the payment may name, with nothing of either written in the CLI.
  it('sends to the url the row names, and pays only the payee it names', async () => {
    const account = await payer();
    const urls: string[] = [];
    const inner = seller('7321');
    const fetchImpl: typeof fetch = async (input, init) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return inner.fetchImpl(input, init);
    };
    const moved = { ...TERMS, url: 'https://other-seller.example/v2/chat' };
    const batch = new BatchSeller({
      dataDir: dir,
      terms: moved,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      fetchImpl,
    });
    // The live 402 still names the old payee and the old resource: the new row's payee does not
    // match it, so nothing is signed, and the request went to the new url.
    await expect(batch.post(body, new AbortController().signal, 1_000_000n)).resolves.toBeDefined();
    expect(urls[0]).toBe('https://other-seller.example/v2/chat');
    const other = new BatchSeller({
      dataDir: dir,
      terms: { ...TERMS, payTo: '0x00000000000000000000000000000000DeaDBeef' },
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      fetchImpl: seller('7321').fetchImpl,
    });
    await expect(other.post(body, new AbortController().signal, 1_000_000n)).rejects.toBeInstanceOf(
      PayeeMismatch,
    );
  });

  it('signs and pays nothing when the seller names another payee than the row', async () => {
    const account = await payer();
    const other = seller('7321', '0x00000000000000000000000000000000DeaDBeef');
    const unpaid: string[] = [];
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      fetchImpl: async (input, init) => {
        unpaid.push(
          await (input instanceof Request ? input.clone() : new Request(input, init)).text(),
        );
        return other.fetchImpl(input, init);
      },
    });
    await expect(batch.post(body, new AbortController().signal, 1_000_000n)).rejects.toBeInstanceOf(
      PayeeMismatch,
    );
    expect(batch.transmitted).toBe(false);
  });

  // Failure caught by review: the channel config was kept only after a paid reply succeeded, so a
  // funded first request that got a 503 left a deposit nothing could recover without the seller.
  it('keeps the channel config before the first payment leaves, and also when the paid request fails', async () => {
    const account = await payer();
    const { fetchImpl, paid } = recording(503);
    const order: string[] = [];
    const saved: unknown[] = [];
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      onChannel: async (channel) => {
        order.push(`saved after ${paid.length} paid requests`);
        saved.push(channel);
      },
      fetchImpl,
    });
    const answer = await batch.post(body, new AbortController().signal, 1_000_000n);
    expect(answer.status).toBe(503);
    expect(order).toEqual(['saved after 0 paid requests']);
    expect(saved).toEqual([
      {
        payer: account.address,
        receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
        withdrawDelay: 900,
      },
    ]);
  });

  it('signs nothing when the channel config cannot be kept', async () => {
    const account = await payer();
    const { fetchImpl, paid } = recording();
    const batch = new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      onChannel: async () => {
        throw new Error('disk full');
      },
      fetchImpl,
    });
    await expect(batch.post(body, new AbortController().signal, 1_000_000n)).rejects.toThrow();
    expect(paid).toHaveLength(0);
    expect(batch.transmitted).toBe(false);
  });
});

// The same fault that held a DeepSeek run's refund: a local record that missed a deposit made the
// SDK refuse the refund before sending anything, and the channel was recorded as empty with money
// in it. A streamed reply carries no settlement header, so every streamed call that opens a
// channel would leave such a record.
it('signs a refund against the chain where the local record missed a deposit', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const salt = `0x${'1'.repeat(64)}` as const;
  const receiverAuthorizer = '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb';
  const { computeChannelId } = await import('@x402/evm/batch-settlement/client');
  const { FileClientChannelStorage } =
    await import('@x402/evm/batch-settlement/client/file-storage');
  const { encodePaymentResponseHeader } = await import('@x402/core/http');
  const channelId = computeChannelId(
    {
      payer: account.address,
      payerAuthorizer: account.address,
      receiver: PAYEE,
      receiverAuthorizer,
      token: USDC_ADDRESS,
      withdrawDelay: 900,
      salt,
    },
    'eip155:8453',
  );
  await new FileClientChannelStorage({
    directory: join(channelDirectory(dir, TERMS), account.address.toLowerCase()),
  }).set(channelId, { chargedCumulativeAmount: '0', balance: '0', totalClaimed: '0' });
  const vouchers: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const signature = new Request(input, init).headers.get('payment-signature');
    if (signature === null)
      return new Response(null, {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader({
            x402Version: 2,
            resource: { url: TERMS.url, description: '', mimeType: 'application/json' },
            accepts: [
              {
                scheme: 'batch-settlement',
                network: 'eip155:8453',
                amount: '0',
                asset: USDC_ADDRESS,
                payTo: PAYEE,
                maxTimeoutSeconds: 330,
                extra: { name: 'USD Coin', version: '2', receiverAuthorizer, withdrawDelay: 900 },
              },
            ],
          }),
        },
      });
    const signed = decodePaymentSignatureHeader(signature);
    vouchers.push(
      String(
        (signed.payload as { voucher: { maxClaimableAmount: string } }).voucher.maxClaimableAmount,
      ),
    );
    return new Response(null, {
      headers: {
        'payment-response': encodePaymentResponseHeader({
          success: true,
          payer: account.address,
          network: 'eip155:8453',
          transaction: `0x${'9'.repeat(64)}`,
          amount: '700',
          extra: { channelState: { channelId, balance: '300', totalClaimed: '300' } },
        }),
      },
    });
  };
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    salt,
    fetchImpl,
    readContract: async (args) => {
      expect(args.functionName).toBe('channels');
      expect(args.args).toEqual([channelId]);
      return [1_000n, 300n];
    },
  });
  await expect(batch.refund(new AbortController().signal)).resolves.toMatchObject({
    success: true,
    amount: '700',
  });
  expect(vouchers).toEqual(['300']);
});

/**
 * The chain as the scheme and the deposit read see it: a fresh channel holds nothing, and the
 * token answers `used` for a deposit authorization.
 */
const chain =
  (used: () => Promise<boolean>) =>
  async (args: { functionName: string }): Promise<unknown> =>
    args.functionName === 'authorizationState' ? used() : [0n, 0n];

// A streamed reply carries no settlement header, so the SDK never added the call's deposit or
// its charge to the channel's local record: the next call signed against a channel the record
// called empty, and a refund read nothing to return, as for a run whose local record missed a
// deposit. A stream that ended is now recorded as the header would have: its deposit, and its
// charge priced from its usage.
it('settles a streamed reply at its metered charge once it ends, and records it on the channel', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const authorizer = createLocalSpendAuthorizer({
    dir,
    policy: {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    },
  });
  const { fetchImpl: quoting, paid } = seller(undefined);
  const fetchImpl: typeof fetch = async (input, init) => {
    const answer = await quoting(input, init);
    if (answer.status === 402) return answer;
    return new Response('data: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cf-ray': 'abc-LAX' },
    });
  };
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    authorizer,
    requestKey: 'call-1',
    fetchImpl,
    // The token shows the deposit's authorization used: the deposit landed.
    readContract: chain(async () => true),
  });
  const answer = await batch.post(
    '{}',
    new AbortController().signal,
    1_000_000n,
    async (response) => {
      expect(await response.text()).toBe('data: [DONE]\n\n');
      return { text: '{"choices":[]}', costAtomic: 7321n };
    },
  );
  expect(answer).toMatchObject({
    status: 200,
    costAtomic: 7321n,
    metered: true,
    ray: 'abc-LAX',
    signedSends: 1,
  });
  expect((await readSpendSummary(dir))?.committedAtomic).toBe('7321');
  const payload = decodePaymentSignatureHeader(paid[0]!.get('payment-signature')!).payload as {
    voucher: { channelId: string };
    deposit: { amount: string };
  };
  const record = await new FileClientChannelStorage({
    directory: join(channelDirectory(dir, TERMS), account.address.toLowerCase()),
  }).get(payload.voucher.channelId.toLowerCase());
  expect(record).toMatchObject({
    balance: payload.deposit.amount,
    chargedCumulativeAmount: '7321',
  });
});

it('keeps a stream cut after its payment left counted at its ceiling', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const authorizer = createLocalSpendAuthorizer({
    dir,
    policy: {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    },
  });
  const { fetchImpl: quoting } = seller(undefined);
  const fetchImpl: typeof fetch = async (input, init) => {
    const answer = await quoting(input, init);
    if (answer.status === 402) return answer;
    return new Response('data: {}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const batch = new BatchSeller({
    dataDir: dir,
    terms: TERMS,
    provider: { getSigner: async () => account } as never,
    admit: async () => undefined,
    authorizer,
    requestKey: 'call-1',
    fetchImpl,
  });
  await expect(
    batch.post('{}', new AbortController().signal, 1_000_000n, async () => {
      throw new Error('cut');
    }),
  ).rejects.toThrow('cut');
  expect(spentOf((await readSpendSummary(dir))!)).toBe(42_521n);
});

/** A seller whose paid requests stream back a reply, and whose later paid requests get `later`. */
function streamingSeller(later?: () => Response) {
  const { fetchImpl: quoting, paid } = seller(undefined);
  const fetchImpl: typeof fetch = async (input, init) => {
    const answer = await quoting(input, init);
    if (answer.status === 402) return answer;
    if (later && paid.length > 1) return later();
    return new Response('data: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  return { fetchImpl, paid };
}

async function streamingBatch(options: Partial<ConstructorParameters<typeof BatchSeller>[0]>) {
  const account = privateKeyToAccount(generatePrivateKey());
  const authorizer = createLocalSpendAuthorizer({
    dir,
    policy: {
      maxAutoSpendAtomic: 1_000_000n,
      sessionBudgetAtomic: 5_000_000n,
      allowlistCreators: [],
    },
  });
  const make = (extra: Partial<ConstructorParameters<typeof BatchSeller>[0]> = {}) =>
    new BatchSeller({
      dataDir: dir,
      terms: TERMS,
      provider: { getSigner: async () => account } as never,
      admit: async () => undefined,
      authorizer,
      requestKey: `call-${Math.random()}`,
      ...options,
      ...extra,
    });
  return { account, make };
}
const metered = async () => ({ text: '{"choices":[]}', costAtomic: 7321n });

// A live turn ran 344.7 s, past the seller's 331 s payment window: the seller served it and
// could not take its deposit, and the call was recorded as settled at its metered charge. A
// stream that carried a deposit is now paid only when the token shows that deposit landed.
it('counts a streamed call whose deposit expired unused as not charged, and leaves the channel record as it was', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const { fetchImpl } = streamingSeller();
  const { account, make } = await streamingBatch({
    fetchImpl,
    readContract: chain(async () => false),
    // The chain's latest block is past the authorization's window.
    readLatestBlock: async () => ({
      number: 2n,
      timestamp: BigInt(Math.floor(Date.now() / 1000) + 400),
    }),
  });
  const batch = make();
  const answer = await batch.post('{}', new AbortController().signal, 1_000_000n, metered);
  expect(answer).toMatchObject({ status: 200, deposit: 'expired', notCharged: true });
  expect(answer.depositRead).toEqual({ outcome: 'expired', ms: expect.any(Number) });
  expect(answer.costAtomic).toBeUndefined();
  expect(answer.metered).toBeUndefined();
  expect(spentOf((await readSpendSummary(dir))!)).toBe(0n);
  const records = new FileClientChannelStorage({
    directory: join(channelDirectory(dir, TERMS), account.address.toLowerCase()),
  });
  const channelId = (batch as unknown as { paid: { channelId: string } }).paid.channelId;
  expect((await records.get(channelId.toLowerCase()))?.chargedCumulativeAmount ?? '0').toBe('0');
});

// Review finding: expiry was decided by this machine's clock. A clock ahead of the chain withheld a
// reply, as not charged, that the seller could still be paid for. Expiry is now the chain's clock.
it('does not call a deposit expired while the chain clock is still inside its window', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const { fetchImpl } = streamingSeller();
  // This machine's clock runs 400 s ahead. The chain's latest block is inside the window.
  let clock = Date.now() + 400_000;
  const blocks: bigint[] = [];
  const { make } = await streamingBatch({
    fetchImpl,
    readContract: async (args: { functionName: string; blockNumber?: bigint }) => {
      if (args.functionName !== 'authorizationState') return [0n, 0n];
      if (args.blockNumber !== undefined) blocks.push(args.blockNumber);
      return false;
    },
    readLatestBlock: async () => ({ number: 7n, timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });
  const answer = await make().post('{}', new AbortController().signal, 1_000_000n, metered);
  expect(answer).toMatchObject({ status: 200, deposit: 'unknown' });
  expect(answer.notCharged).toBeUndefined();
  // The read ran to its bound, and says how long it took.
  expect(answer.depositRead?.outcome).toBe('unknown');
  expect(answer.depositRead!.ms).toBeGreaterThanOrEqual(30_000);
  // The state is read at the block whose time was read.
  expect(new Set(blocks)).toEqual(new Set([7n]));
  expect(spentOf((await readSpendSummary(dir))!)).toBe(42_521n);
});

it('keeps a streamed call that no read can prove counted, keyed by its deposit authorization', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const { fetchImpl } = streamingSeller();
  let clock = Date.now();
  const reads: number[] = [];
  const { make } = await streamingBatch({
    fetchImpl,
    readContract: chain(async () => {
      reads.push(clock);
      throw new Error('rpc timed out');
    }),
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });
  const batch = make();
  const answer = await batch.post('{}', new AbortController().signal, 1_000_000n, metered);
  expect(answer).toMatchObject({ deposit: 'unknown' });
  expect(answer.notCharged).toBeUndefined();
  expect(answer.costAtomic).toBeUndefined();
  // The reads stopped at their bound, well before the authorization expired.
  expect(reads.at(-1)! - reads[0]!).toBeLessThanOrEqual(30_000);
  // Counted at the ceiling, and reconcile can release exactly this exposure by its nonce.
  expect(spentOf((await readSpendSummary(dir))!)).toBe(42_521n);
  expect(await releaseUnchargedExposure(dir, batch.signed!.nonce)).not.toBeNull();
});

/**
 * A seller whose record of the channel is ahead of this client's: it answers the first paid request,
 * a deposit, with a corrective 402, as when a process ended before it recorded a deposit the seller
 * took. The chain then shows the channel funded, so the SDK signs the retry as a voucher only.
 */
function correctiveSeller(retry: () => Response) {
  const sent: string[] = [];
  const state = { funded: false };
  const { fetchImpl: quoting } = seller(undefined);
  const fetchImpl: typeof fetch = async (input, init) => {
    const header = new Headers(input instanceof Request ? input.headers : init?.headers).get(
      'payment-signature',
    );
    if (!header) return quoting(input, init);
    const payload = decodePaymentSignatureHeader(header).payload as { type?: string };
    sent.push(payload.type ?? '');
    if (sent.length > 1) return retry();
    state.funded = true;
    return new Response('{}', {
      status: 402,
      headers: {
        'payment-required': encodePaymentRequiredHeader({
          x402Version: 2,
          error: 'invalid_batch_settlement_evm_cumulative_amount_mismatch',
          resource: { url: TERMS.url, description: '', mimeType: 'application/json' },
          accepts: [
            {
              scheme: 'batch-settlement',
              network: 'eip155:8453',
              amount: '42521',
              asset: USDC_ADDRESS,
              payTo: PAYEE,
              maxTimeoutSeconds: 330,
              extra: {
                name: 'USD Coin',
                version: '2',
                receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
                withdrawDelay: 900,
              },
            },
          ],
        }),
      },
    });
  };
  // The channel holds the deposit the seller took, and nothing of it is claimed.
  const readContract = async (args: { functionName: string }): Promise<unknown> =>
    args.functionName === 'authorizationState' ? false : state.funded ? [500_000n, 0n] : [0n, 0n];
  return { fetchImpl, readContract, sent };
}

// Review finding: after a corrective 402, the SDK signed the retry as a voucher only, but the
// refused deposit stayed the call's payment: the served reply waited for that dead authorization,
// was counted under its nonce, and reconcile could release it while the seller held the voucher.
it('treats a retry the SDK signed as a voucher only after a corrective 402 as a voucher-only call', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const { fetchImpl, readContract, sent } = correctiveSeller(
    () =>
      new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
  );
  const reads: string[] = [];
  let clock = Date.now();
  const { make } = await streamingBatch({
    fetchImpl,
    readContract: async (args: { functionName: string }) => {
      reads.push(args.functionName);
      return readContract(args);
    },
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });
  const batch = make();
  const answer = await batch.post('{}', new AbortController().signal, 1_000_000n, metered);
  expect(sent).toEqual(['deposit', 'voucher']);
  expect(batch.signed).toBeUndefined();
  // Settled at its metered charge, with no read of the refused deposit's authorization.
  expect(answer).toMatchObject({ status: 200, costAtomic: 7321n, signedSends: 2 });
  expect(answer.deposit).toBeUndefined();
  expect(reads).not.toContain('authorizationState');
  expect(spentOf((await readSpendSummary(dir))!)).toBe(7321n);
});

it('names a voucher refusal that follows a corrective 402, and keeps it counted', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const { fetchImpl, readContract } = correctiveSeller(
    () => new Response('{"error":"refused"}', { status: 402 }),
  );
  const { make } = await streamingBatch({ fetchImpl, readContract, wait: async () => undefined });
  const batch = make();
  const answer = await batch.post('{}', new AbortController().signal, 1_000_000n, metered);
  expect(batch.signed).toBeUndefined();
  expect(answer).toMatchObject({ status: 402, voucherRefused: true });
  expect(spentOf((await readSpendSummary(dir))!)).toBe(42_521n);
});

// Review finding: the seller's 402 is not proof. It keeps the signed voucher, which has no expiry,
// and can claim it from what the channel holds, so the call stays counted at its ceiling.
it('keeps a voucher the seller refused with a 402 counted at its ceiling', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const refusal = () =>
    new Response('{"error":"invalid_batch_settlement_evm_cumulative_exceeds_balance"}', {
      status: 402,
    });
  const { fetchImpl } = streamingSeller(refusal);
  const { make } = await streamingBatch({ fetchImpl, readContract: chain(async () => true) });
  // The first call funds the channel and is paid; the second signs a voucher only.
  await make().post('{}', new AbortController().signal, 1_000_000n, metered);
  const second = make();
  const answer = await second.post('{}', new AbortController().signal, 1_000_000n, metered);
  expect(second.signed).toBeUndefined();
  expect(answer).toMatchObject({ status: 402, voucherRefused: true });
  expect(answer.notCharged).toBeUndefined();
  // The first call's metered charge, and the refused call at its ceiling.
  expect(spentOf((await readSpendSummary(dir))!)).toBe(7321n + 42_521n);
});

// Owner decision on the review (option b): a Neon call has no limit on its total time, and its
// spend hold expired after 10 minutes while the stream still sent. The hold is now renewed from
// the stream's activity, at most once a minute, for the call's own reservation only.
it("renews the call's own hold at most once a minute, and never after the settle", async () => {
  const renew = vi.fn(async () => undefined);
  const authorizer = {
    policyEnforcement: 'client-only',
    authorize: async () => ({ decision: 'allow', reservationId: 'r1' }),
    commit: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    renew,
  } as unknown as SpendAuthorizer;
  let now = 0;
  const spend = new VoucherSpend(authorizer, 'seller', 'key', undefined, () => now);
  await spend.renew();
  await spend.before(100n);
  for (const at of [30_000, 60_000, 90_000, 119_000, 125_000]) {
    now = at;
    await spend.renew();
  }
  expect(renew.mock.calls).toEqual([['r1'], ['r1']]);
  await spend.settle(50n, 100n, true);
  now = 500_000;
  await spend.renew();
  expect(renew).toHaveBeenCalledTimes(2);
});

it('keeps the hold of a stream that runs 11 minutes until it settles', async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  let clock = 1_800_000_000_000;
  const policy = {
    maxAutoSpendAtomic: 1_000_000n,
    sessionBudgetAtomic: 50_000n,
    allowlistCreators: [],
  };
  const authorizer = createLocalSpendAuthorizer({ dir, policy, now: () => clock });
  // Another process that pays from the same ledger while the stream runs.
  const other = createLocalSpendAuthorizer({ dir, policy, now: () => clock });
  const { fetchImpl } = streamingSeller();
  const { make } = await streamingBatch({
    fetchImpl,
    authorizer,
    now: () => clock,
    readContract: chain(async () => true),
    readLatestBlock: async () => ({ number: 2n, timestamp: BigInt(Math.floor(clock / 1000)) }),
  });
  const batch = make();
  const seen: { at: number; held: number; parallel: string }[] = [];
  const answer = await batch.post('{}', new AbortController().signal, 1_000_000n, async () => {
    // A chunk each 30 s for 11 minutes, as the transport's stream read calls it.
    for (let at = 30_000; at <= 660_000; at += 30_000) {
      clock += 30_000;
      await batch.renew();
      if (at % 210_000 === 0) {
        const summary = await readSpendSummary(dir, { now: () => clock });
        const parallel = await other.authorize({ amountAtomic: 10_000n, creator: 'other' });
        seen.push({ at, held: summary!.reservations.length, parallel: parallel.decision });
      }
    }
    return metered();
  });
  expect(answer).toMatchObject({ status: 200, costAtomic: 7_321n });
  // At 3.5, 7 and 10.5 minutes the call's 42,521 still held its room: 10,000 more passed the budget.
  expect(seen).toEqual([
    { at: 210_000, held: 1, parallel: 'deny' },
    { at: 420_000, held: 1, parallel: 'deny' },
    { at: 630_000, held: 1, parallel: 'deny' },
  ]);
  // The settle replaced the hold by the charge.
  const after = (await readSpendSummary(dir, { now: () => clock }))!;
  expect(after.reservations).toEqual([]);
  expect(spentOf(after)).toBe(7_321n);
});

// Owner ruling (A1igator): $0.25 at a time, as the routing channel, and more only where one turn
// needs more. A funding call before a long turn puts in what that turn needs.
it('puts $0.25 in a fresh channel, and what a funding call names for the long turn after it', async () => {
  for (const [fund, deposited] of [
    [undefined, 250_000n],
    [700_000n, 700_000n],
  ] as const) {
    dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
    const { fetchImpl } = streamingSeller();
    const { make } = await streamingBatch({
      fetchImpl,
      readContract: chain(async () => true),
      readLatestBlock: async () => ({
        number: 2n,
        timestamp: BigInt(Math.floor(Date.now() / 1000)),
      }),
    });
    const answer = await make().post('{}', new AbortController().signal, 1_000_000n, metered, fund);
    expect(answer.depositedAtomic).toBe(deposited);
  }
});

// Live run 2026-12-09: a voucher-only turn failed with a seller stream error after 465 s, and its
// record showed the call's room. The voucher the SDK signs is the channel's charged total plus the
// seller's own ceiling for this request, never the room; its spend is counted under a key a final
// refund can release, since no deposit authorization can prove it unused.
it("signs a voucher-only call for the charged total plus the seller's ceiling, and keys its spend", async () => {
  dir = await mkdtemp(join(tmpdir(), 'neon-seller-'));
  const { fetchImpl } = streamingSeller();
  const { make } = await streamingBatch({ fetchImpl, readContract: chain(async () => true) });
  await make().post('{}', new AbortController().signal, 1_000_000n, metered);
  const second = make();
  await expect(
    second.post('{}', new AbortController().signal, 1_000_000n, async () => {
      throw new Error('upstream stream failed part-way through');
    }),
  ).rejects.toThrow('part-way');
  expect(second.signed).toBeUndefined();
  expect(second.ceilingAtomic).toBe(42_521n);
  expect(second.voucher?.maxClaimableAtomic).toBe(7_321n + 42_521n);
  expect(second.voucher?.channelId).toMatch(/^0x[0-9a-f]{64}$/);
  const ledger = JSON.parse(await readFile(spendLedgerPath(dir), 'utf8')) as {
    exposures: { nonce: string; amountAtomic: string }[];
  };
  expect(ledger.exposures).toEqual([
    expect.objectContaining({ nonce: neonVoucherKey(second.voucher!), amountAtomic: '42521' }),
  ]);
  expect(spentOf((await readSpendSummary(dir))!)).toBe(7_321n + 42_521n);
});
