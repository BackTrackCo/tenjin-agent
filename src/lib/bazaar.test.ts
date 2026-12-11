import { afterEach, describe, expect, it, vi } from 'vitest';
import { sweepRegistries, verifyAgainstRegistries } from './bazaar';
import type { PaymentRequirements } from '@x402/core/types';
const UV = 'https://facilitator.ultravioletadao.xyz';
const URL = 'https://seller.example/search';
const LIVE: PaymentRequirements = {
  scheme: 'exact',
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  payTo: '0x1111111111111111111111111111111111111111',
  amount: '100000',
  maxTimeoutSeconds: 300,
  extra: {},
};
const item = (over: Record<string, unknown> = {}) => ({
  url: URL,
  type: 'http',
  x402Version: 2,
  accepts: [LIVE],
  lastUpdated: 1789054515,
  ...over,
});
function page(items: unknown[], offset = 0, total = items.length, limit = 100) {
  return Response.json({ items, pagination: { offset, total, limit } });
}
function stub(handler: (url: globalThis.URL) => Response | Promise<Response>) {
  const mock = vi.fn((input: string | globalThis.URL | Request) =>
    handler(new globalThis.URL(String(input))),
  );
  vi.stubGlobal('fetch', mock);
  return mock;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Ultravioleta discovery adapter', () => {
  it('preserves the seller name and advertised request schema', async () => {
    const extensions = { bazaar: { info: { input: { method: 'POST', body: { text: 'hello' } } } } };
    stub(() => page([item({ serviceName: 'Speech API', extensions })]));
    const sweep = await sweepRegistries([UV], { timeoutMs: 1000, query: 'speech' });
    expect(sweep.resources[0]).toMatchObject({ serviceName: 'Speech API', extensions });
  });

  it('verifies a payment against a listing whose display metadata is malformed', async () => {
    stub(() => page([item({ serviceName: null, extensions: 'none' })]));
    await expect(verifyAgainstRegistries([UV], URL, LIVE, 1000)).resolves.toEqual({
      outcome: 'verified',
      registry: UV,
    });
  });

  it('reports a standard registry search cursor as incomplete coverage', async () => {
    stub(() =>
      Response.json({
        x402Version: 2,
        resources: [{ ...item(), resource: URL }],
        pagination: { limit: 20, cursor: 'more' },
      }),
    );
    const sweep = await sweepRegistries(['https://registry.test'], {
      timeoutMs: 1000,
      query: 'speech',
    });
    expect(sweep.resources).toHaveLength(1);
    expect(sweep.errors).toEqual([
      { registry: 'https://registry.test', message: 'Registry search returned partial results' },
    ]);
  });

  it('translates search to supported params, normalizes timestamps and filters resource types locally', async () => {
    const fetch = stub((url) => {
      expect(url.pathname).toBe('/discovery/resources');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        q: 'search',
        limit: '100',
        offset: '0',
      });
      return page([item(), item({ type: 'mcp', url: 'https://seller.example/mcp' })]);
    });
    const sweep = await sweepRegistries([`${UV.toUpperCase()}/`], {
      timeoutMs: 1000,
      query: 'search',
    });
    expect(sweep.errors).toEqual([]);
    expect(sweep.skippedNonHttp).toBe(1);
    expect(sweep.resources).toEqual([
      {
        url: URL,
        registry: `${UV.toUpperCase()}/`,
        accepts: [LIVE],
        lastUpdated: new Date(1789054515 * 1000).toISOString(),
      },
    ]);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('sweeps without sending a type, payTo or q parameter', async () => {
    stub((url) => {
      expect([...url.searchParams.keys()]).toEqual(['limit', 'offset']);
      return page([item()]);
    });
    expect((await sweepRegistries([UV], { timeoutMs: 1000 })).resources).toHaveLength(1);
  });
  it('queries the exact identity and checks all candidates, including a later page', async () => {
    const fetch = stub((url) => {
      expect(url.searchParams.get('q')).toBe(URL);
      const offset = Number(url.searchParams.get('offset'));
      return offset === 0
        ? page([item({ url: `${URL}/nearby` })], 0, 2, 1)
        : page([item()], 1, 2, 1);
    });
    expect(await verifyAgainstRegistries([UV], `${URL}?q=a`, LIVE, 1000)).toEqual({
      outcome: 'verified',
      registry: UV,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    [[]],
    [[item({ url: 'https://seller.example/' })]],
    [[item({ url: 'https://seller.example/{path}' })]],
    [[item({ url: `${URL}/other` })]],
  ])('does not treat nearby or template matches as an exact listing', async (items) => {
    stub(() => page(items));
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toEqual({ outcome: 'unlisted' });
  });
  it('preserves unsupported options instead of turning them into exact payment evidence', async () => {
    const unsupported = {
      ...LIVE,
      scheme: 'upto',
      network: 'eip155:43114',
      asset: 'other-token',
      amount: '800000',
      payTo: 'another-recipient',
    };
    stub(() => page([item({ accepts: [unsupported] })]));
    expect((await sweepRegistries([UV], { timeoutMs: 1000 })).resources[0]?.accepts).toEqual([
      unsupported,
    ]);
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'mismatch',
    });
  });
  it.each([
    ['the Base entry first', [0, 1]],
    ['the Base entry last', [1, 0]],
  ])('names the gap of the entry closest to the live terms, %s', async (_, order) => {
    // A seller listed on Base and Solana at a cheaper model's price: the
    // Base entry differs only in its amount, so that is the reason given.
    const base = { ...LIVE, amount: '15000' };
    const solana = {
      ...LIVE,
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      payTo: '5hqrYCkTNe5z9Uc8o29KDNd2Gn9YreE6ZthZ7QY5hrKY',
      amount: '15000',
    };
    const entries = [base, solana];
    stub(() => page([item({ accepts: order!.map((index) => entries[index!]) })]));
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toEqual({
      outcome: 'mismatch',
      registry: UV,
      detail: 'live amount 100000 exceeds the advertised 15000',
    });
  });
  it.each([
    { accepts: [{ ...LIVE, amount: undefined }] },
    { accepts: [{ ...LIVE, amount: null }] },
    { accepts: [{ ...LIVE, amount: '' }] },
    { accepts: [{ ...LIVE, amount: '-1' }] },
    { url: 'not-a-url' },
    { lastUpdated: '1789054515' },
    { lastUpdated: 1e30 },
    { accepts: null },
  ])('malformed record is unverifiable: %j', async (over) => {
    stub(() => page([item(over)]));
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'unavailable',
    });
  });
  it('keeps valid listings beside malformed records and reports the partial sweep', async () => {
    stub(() => page([item({ accepts: null }), item()]));
    const sweep = await sweepRegistries([UV], { timeoutMs: 1000 });
    expect(sweep.resources).toHaveLength(1);
    expect(sweep.resources[0]).toMatchObject({ url: URL, accepts: [LIVE] });
    expect(sweep.errors).toEqual([{ registry: UV, message: expect.stringContaining('malformed') }]);
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toEqual({
      outcome: 'verified',
      registry: UV,
    });
  });
  it('advances past malformed records and retains their warning across pages', async () => {
    const fetch = stub((url) => {
      const offset = Number(url.searchParams.get('offset'));
      expect([0, 2]).toContain(offset);
      return offset === 0
        ? page([item({ accepts: null }), item({ url: `${URL}/nearby` })], 0, 3, 2)
        : page([item({ url: `${URL}/other` })], 2, 3, 2);
    });
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'unavailable',
      errors: [{ message: expect.stringContaining('malformed') }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const sweep = await sweepRegistries([UV], { timeoutMs: 1000 });
    expect(sweep.resources.map((resource) => resource.url)).toEqual([
      `${URL}/nearby`,
      `${URL}/other`,
    ]);
    expect(sweep.errors).toHaveLength(1);
  });
  it('reports bounded pagination as incomplete, never proof of no listing', async () => {
    const fetch = stub((url) =>
      page([item({ url: `${URL}/nearby` })], Number(url.searchParams.get('offset')), 1000, 1),
    );
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'unavailable',
      errors: [{ message: expect.stringContaining('truncated') }],
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    const sweep = await sweepRegistries([UV], { timeoutMs: 1000 });
    expect(sweep.resources).toHaveLength(5);
    expect(sweep.errors).toHaveLength(1);
  });
  it('reports stalled or inconsistent pagination as incomplete', async () => {
    stub(() => page([], 0, 99));
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'unavailable',
    });
    stub(() => page([item()], 20, 99));
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'unavailable',
    });
  });
  it('bounds the whole lookup, including all registries, by one deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fetch = stub(() => new Promise(() => {}));
    let settled: unknown;
    void verifyAgainstRegistries([UV, 'https://another.test'], URL, LIVE, 30).then(
      (r) => (settled = r),
    );
    // The first registry stalls past the whole 30 ms, so the second is never asked.
    await vi.advanceTimersByTimeAsync(30);
    expect(settled).toMatchObject({ outcome: 'unavailable' });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('bounds response bytes before parsing', async () => {
    stub(() => new Response('x'.repeat(2 * 1024 * 1024 + 1)));
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'unavailable',
    });
  });
  it('ignores health and freshness as authorization evidence', async () => {
    stub(() =>
      page([
        item({
          accepts: [],
          health: { status: 'alive' },
          priceFreshness: 'fresh',
          observedTerms: { accepts: [LIVE] },
        }),
      ]),
    );
    expect(await verifyAgainstRegistries([UV], URL, LIVE, 1000)).toMatchObject({
      outcome: 'mismatch',
    });
  });
});

describe('standard registries', () => {
  const standard = {
    resource: URL,
    type: 'http',
    x402Version: 2,
    accepts: [LIVE],
    lastUpdated: '2026-09-24T00:00:00Z',
  };
  it('keeps CDP and custom search on the existing SDK route', async () => {
    const fetch = stub((url) => {
      expect(url.pathname).toBe('/discovery/search');
      expect(url.searchParams.has('q')).toBe(false);
      return Response.json({ resources: [standard] });
    });
    const sweep = await sweepRegistries(['https://api.cdp.coinbase.com', 'https://custom.test'], {
      query: 'weather',
      timeoutMs: 1000,
    });
    expect(sweep.errors).toEqual([]);
    expect(sweep.resources).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('keeps PayAI fallback on SDK listResources with its recipient filter', async () => {
    const fetch = stub((url) => {
      if (url.pathname.endsWith('/search')) return new Response('', { status: 404 });
      expect(url.searchParams.get('type')).toBe('http');
      expect(url.searchParams.get('payTo')).toBe(LIVE.payTo);
      return page([standard]);
    });
    expect(
      await verifyAgainstRegistries(['https://facilitator.payai.network'], URL, LIVE, 1000),
    ).toMatchObject({ outcome: 'verified' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('a search with truncated results does not prove absence', async () => {
    stub(() => Response.json({ resources: [], partialResults: true }));
    expect(await verifyAgainstRegistries(['https://registry.test'], URL, LIVE, 1000)).toMatchObject(
      { outcome: 'unavailable' },
    );
  });
  it('an answered empty registry cannot hide another unavailable registry', async () => {
    stub((url) =>
      url.host === 'down.test'
        ? new Response('', { status: 503 })
        : Response.json({ resources: [] }),
    );
    expect(
      await verifyAgainstRegistries(['https://empty.test', 'https://down.test'], URL, LIVE, 1000),
    ).toMatchObject({ outcome: 'unavailable' });
  });
  it('pay-time search is by identity so a different listed recipient is a mismatch', async () => {
    stub((url) => {
      expect(url.searchParams.has('payTo')).toBe(false);
      return Response.json({
        resources: [
          {
            ...standard,
            accepts: [{ ...LIVE, payTo: '0x2222222222222222222222222222222222222222' }],
          },
        ],
      });
    });
    expect(await verifyAgainstRegistries(['https://registry.test'], URL, LIVE, 1000)).toMatchObject(
      { outcome: 'mismatch', detail: expect.stringContaining('payTo') },
    );
  });
});
