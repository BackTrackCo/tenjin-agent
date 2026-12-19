import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { httpRequest } from '../lib/http';
import { FEE_ABOVE_CEILING } from './fee';
import { FakeRouter, TEST_POLICY, payerDeps } from './fee-test-utils';
import { ROUTE_PAID_PATH, RouteSkipped } from './decision';
import { RoutingPayer } from './routing-payer';

/** An operation's own quote binds the payer even when the configured limit is higher. */
const BASE = 'https://router.test';
const wallet = privateKeyToAccount(generatePrivateKey());

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'router-operation-payer-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function send(route: ReturnType<RoutingPayer['routeFor']>, fake: FakeRouter) {
  return route.send(`${BASE}${ROUTE_PAID_PATH}`, {
    method: 'POST',
    timeoutMs: 5000,
    jsonBody: { schemaVersion: 1, operation: 'x', run: 'r' },
    fetchImpl: fake.fetch,
  } as Parameters<typeof httpRequest>[1]);
}

describe('the fee an operation run was approved for', () => {
  it('is not signed when the live 402 is above it', async () => {
    const fake = new FakeRouter({ amount: '1500', legacy: true });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const route = payer.routeFor(BASE, 750n);
    const refused = await send(route, fake).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RouteSkipped);
    expect((refused as RouteSkipped).why).toBe(FEE_ABOVE_CEILING);
    expect(fake.settledFees).toBe(0);
    expect(fake.deposits).toBe(0);
    await payer.idle();
  });

  it.each([300_000n, undefined])(
    'pays a $0.30 fee within the user limit and operation limit %s',
    async (limit) => {
      const fake = new FakeRouter({ amount: '300000', legacy: true, warmAmount: '3000' });
      const payer = new RoutingPayer(
        payerDeps(fake, dir, wallet, {
          policy: async () => ({ ...TEST_POLICY, maxAutoSpendAtomic: 1_000_000n }),
        }),
      );
      const response = await send(payer.routeFor(BASE, limit), fake);
      expect(response.ok).toBe(true);
      expect(fake.paidAmounts).toEqual([300_000n]);
      await payer.idle();
    },
  );

  it.each([750n, 3000n])(
    'leaves the service maximum in the daily budget when funding a %s fee',
    async (fee) => {
      const fake = new FakeRouter({ amount: fee.toString() });
      const policy = { ...TEST_POLICY, sessionBudgetAtomic: 20_000n };
      const deps = payerDeps(fake, dir, wallet, { policy: async () => policy });
      const payer = new RoutingPayer(deps);
      expect((await send(payer.routeFor(BASE, fee, false, 5500n), fake)).ok).toBe(true);
      await payer.idle();
      const authorizer = deps.authorizer(policy);
      const service = await authorizer.authorize({
        mode: 'automatic',
        creator: 'service.test',
        amountAtomic: 5500n,
      });
      expect(service.decision).toBe('allow');
      await authorizer.release(service.reservationId);
      expect(fake.paidAmounts).toEqual([fee]);
    },
  );

  it('leaves room for the service when a voucher brings the channel below its refill threshold', async () => {
    const fake = new FakeRouter({ amount: '48000', warmAmount: '3000' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 55_500n };
    const deps = payerDeps(fake, dir, wallet, { policy: async () => policy });
    const payer = new RoutingPayer(deps);
    await send(payer.routeFor(BASE, 48_000n), fake);
    await payer.idle();
    fake.requirement.amount = '750';
    await send(payer.routeFor(BASE, 750n, false, 5500n), fake);
    await payer.idle();
    expect(fake.paidAmounts).toEqual([48_000n, 750n]);
    expect(fake.deposits).toBe(1);
  });

  it('rechecks service room when a startup top-up funds the channel after admission', async () => {
    const fake = new FakeRouter({ amount: '750', warmAmount: '3000' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 20_000n };
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    const route = payer.routeFor(BASE, 750n, false, 5500n);
    await payer.prewarm();
    await payer.topUpIfLow(BASE);
    await payer.idle();
    expect(fake.depositedOn).toEqual(['warm']);
    await expect(send(route, fake)).rejects.toMatchObject({ why: 'budget_reached' });
    await payer.idle();
    expect(fake.paidAmounts).toEqual([]);
  });

  it('refuses before paying if the daily room left after the service cannot cover the deposit', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 6249n };
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    await expect(send(payer.routeFor(BASE, 750n, false, 5500n), fake)).rejects.toMatchObject({
      why: 'budget_reached',
    });
    await payer.idle();
    expect(fake.paidRequests()).toBe(0);
  });

  it('rechecks the service room under the ledger lock if another call spends during sizing', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 20_000n };
    const other = payerDeps(fake, dir, wallet).authorizer(policy);
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, {
        policy: async () => policy,
        walletBalance: async () => {
          const spend = await other.authorize({
            mode: 'automatic',
            creator: 'other.test',
            amountAtomic: 1000n,
          });
          await other.commit(spend.reservationId, 1000n);
          return 100_000n;
        },
      }),
    );
    await expect(send(payer.routeFor(BASE, 750n, false, 5500n), fake)).rejects.toMatchObject({
      why: 'budget_reached',
    });
    await payer.idle();
    expect(fake.paidRequests()).toBe(0);
  });

  it('keeps the quoted service amount liquid when it exceeds the usual wallet reserve', async () => {
    const fake = new FakeRouter({ amount: '12000' });
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, {
        walletBalance: async () => 100_000n,
      }),
    );
    await send(payer.routeFor(BASE, 12_000n, false, 88_000n), fake);
    await payer.idle();
    expect([...fake.channels.values()][0]).toMatchObject({ balance: 12_000n, charged: 12_000n });
  });

  it('does not charge a manually approved service against the automatic deposit budget', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 750n };
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    await send(payer.routeFor(BASE, 750n, true, 5500n), fake);
    await payer.idle();
    expect([...fake.channels.values()][0]).toMatchObject({ balance: 750n, charged: 750n });
  });

  it('is paid from a funded channel when a person approved it, though the per-call limit is below it', async () => {
    let policy = TEST_POLICY;
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    // An ordinary fee first: its deposit funds the channel.
    expect((await send(payer.routeFor(BASE, 750n), fake)).ok).toBe(true);
    await payer.idle();
    const deposits = fake.deposits;
    policy = { ...TEST_POLICY, maxAutoSpendAtomic: 0n };
    // Not approved: the per-call limit refuses it, and nothing is paid.
    const refused = await send(payer.routeFor(BASE, 750n), fake).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RouteSkipped);
    expect(fake.settledFees).toBe(1);
    // Approved: the voucher is paid, with no deposit.
    expect((await send(payer.routeFor(BASE, 750n, true), fake)).ok).toBe(true);
    expect(fake.settledFees).toBe(2);
    expect(fake.deposits).toBe(deposits);
    await payer.idle();
  });

  it('is still held to the creator allowlist when a person approved it', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const policy = { ...TEST_POLICY, allowlistCreators: ['someone-else.example'] };
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    const refused = await send(payer.routeFor(BASE, 750n, true), fake).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RouteSkipped);
    expect((refused as RouteSkipped).why).toBe('not_allowlisted');
    expect(fake.settledFees).toBe(0);
    await payer.idle();
  });

  it('is still held to its amount when a person approved it', async () => {
    const fake = new FakeRouter({ amount: '1500', legacy: true });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const refused = await send(payer.routeFor(BASE, 750n, true), fake).catch((err: unknown) => err);
    expect((refused as RouteSkipped).why).toBe(FEE_ABOVE_CEILING);
    expect(fake.settledFees).toBe(0);
    await payer.idle();
  });
});
