import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { isBatchSettlementRefundPayload } from '@x402/evm';
import { computeChannelId } from '@x402/evm/batch-settlement/client';
import { parseSIWxHeader } from '@x402/extensions/sign-in-with-x';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SIWX_HEADER } from '../lib/siwx';
import { testSigner } from '../router/fee-test-utils';
import { modelChannelDir, modelChannelScope } from '../router/model-channel';
import { refundModelRoutingLane } from './model-routing-refund';

const origin = 'https://router.test';
const route = `${origin}/api/model-router/route`;
const lane = `${origin}/api/x402-router/route`;
const network = 'eip155:8453';
const transaction = `0x${'9'.repeat(64)}` as const;
/** The route's unpaid 402, as `withModelPayment(MODEL_ROUTE, MODEL_ROUTING_FEE_ATOMIC)` sends it. */
const routeTerms: PaymentRequirements = {
  scheme: 'batch-settlement',
  network,
  asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  payTo: '0xfedcbafedcbafedcbafedcbafedcbafedcbafedc',
  amount: '5000',
  maxTimeoutSeconds: 300,
  extra: {
    receiverAuthorizer: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    withdrawDelay: 108_000,
    name: 'USD Coin',
    version: '2',
  },
};

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'routing-refund-'));
  dirs.push(dataDir);
  const signer = testSigner();
  const channelId = computeChannelId(
    {
      payer: signer.address.toLowerCase() as `0x${string}`,
      payerAuthorizer: signer.address.toLowerCase() as `0x${string}`,
      receiver: routeTerms.payTo as `0x${string}`,
      receiverAuthorizer: routeTerms.extra.receiverAuthorizer as `0x${string}`,
      token: routeTerms.asset as `0x${string}`,
      withdrawDelay: routeTerms.extra.withdrawDelay as number,
      salt: modelChannelScope(origin, 'model-routing').salt,
    },
    network,
  );
  const dir = join(modelChannelDir(dataDir, signer.address, 'model-routing', origin), 'client');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${channelId}.json`),
    JSON.stringify({ chargedCumulativeAmount: '300', balance: '1000', totalClaimed: '300' }),
  );
  const chain = { balance: 1000n, claimed: 300n, settles: true };
  const refunds: { body: unknown; signature: string; siwx: string | null }[] = [];
  const answers = {
    probe: () =>
      new Response('{"error":"payment required"}', {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader({
            x402Version: 2,
            resource: { url: route },
            accepts: [routeTerms],
          }),
        },
      }),
    amount: (refunded: bigint) => refunded.toString(),
    lane: () => new Response('not found', { status: 404 }),
  };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    const signature = headers.get('payment-signature');
    // The tool lane is only ever asked for its terms, unpaid.
    if (input === lane) {
      expect(signature).toBeNull();
      return answers.lane();
    }
    // The router takes this refund only on the route itself, and only by POST.
    expect(input).toBe(route);
    if (signature === null) return answers.probe();
    refunds.push({ body: init?.body, signature, siwx: headers.get(SIWX_HEADER) });
    const refunded = chain.balance - chain.claimed;
    if (chain.settles) chain.balance = chain.claimed;
    return new Response(null, {
      headers: {
        'payment-response': encodePaymentResponseHeader({
          success: true,
          payer: signer.address.toLowerCase(),
          network,
          transaction,
          amount: answers.amount(refunded),
          extra: {
            channelState: {
              channelId,
              balance: chain.claimed.toString(),
              totalClaimed: chain.claimed.toString(),
            },
          },
        }),
      },
    });
  });
  const deps = {
    getSigner: async () => signer,
    readChainId: async () => 8453,
    readContract: async (args: { functionName: string; args?: readonly unknown[] }) => {
      expect(args.functionName).toBe('channels');
      return [chain.balance, chain.claimed];
    },
    fetchImpl,
  };
  return { dataDir, signer, channelId, chain, refunds, answers, fetchImpl, deps: deps as never };
}

it("refunds the routing channel in full, in the shape the router's refund check accepts", async () => {
  const { dataDir, signer, channelId, refunds, deps } = await fixture();

  await expect(refundModelRoutingLane(dataDir, origin, signer.address, deps)).resolves.toEqual([
    { channelId, state: 'refunded', amountAtomic: '700', transaction },
  ]);

  expect(refunds).toHaveLength(1);
  const [refund] = refunds;
  const signed = decodePaymentSignatureHeader(refund!.signature);
  // lib/payments/batch-settlement-refund.ts: the SDK's guard, then no key past these three.
  expect(isBatchSettlementRefundPayload(signed.payload)).toBe(true);
  expect(Object.keys(signed.payload).sort()).toEqual(['channelConfig', 'type', 'voucher']);
  // withModelPayment(MODEL_ROUTE, 0n): the route's terms at amount 0, matched field by field.
  const { amount, ...terms } = routeTerms;
  expect(signed.accepted).toMatchObject({ ...terms, amount: '0' });
  expect(amount).not.toBe('0');
  // The wallet proof the refund check requires, from the payer.
  expect(parseSIWxHeader(refund!.siwx!)).toMatchObject({
    address: signer.address,
    domain: new URL(origin).host,
  });
  // A refund carries no body: the route reads it before the body.
  expect(refund!.body).toBeUndefined();
});

it('leaves a channel that holds nothing above its claims, and asks the router nothing', async () => {
  const { dataDir, signer, channelId, chain, fetchImpl, deps } = await fixture();
  chain.balance = chain.claimed;
  await expect(refundModelRoutingLane(dataDir, origin, signer.address, deps)).resolves.toEqual([
    { channelId, state: 'empty' },
  ]);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("refunds with the model router off, on the tool lane's terms, sent to the route", async () => {
  const { dataDir, signer, refunds, answers, deps } = await fixture();
  // The router's answer to an unpaid route call while MODEL_ROUTER_API is off.
  answers.probe = () => new Response('{"error":"model_disabled"}', { status: 404 });
  answers.lane = () =>
    new Response(null, {
      status: 402,
      headers: {
        'payment-required': encodePaymentRequiredHeader({
          x402Version: 2,
          resource: { url: lane },
          accepts: [{ ...routeTerms, amount: '1000' }],
        }),
      },
    });
  const [result] = await refundModelRoutingLane(dataDir, origin, signer.address, deps);
  expect(result).toMatchObject({ state: 'refunded', amountAtomic: '700' });
  expect(refunds).toHaveLength(1);
});

it('fails, refunding nothing, when neither lane names terms', async () => {
  const { dataDir, signer, refunds, answers, deps } = await fixture();
  answers.probe = () => new Response('not found', { status: 404 });
  await expect(refundModelRoutingLane(dataDir, origin, signer.address, deps)).rejects.toThrow(
    /no refund terms \(HTTP 404\)/,
  );
  expect(refunds).toEqual([]);
});

it("signs nothing when the tool lane's terms make another channel", async () => {
  const { dataDir, signer, refunds, answers, deps } = await fixture();
  answers.probe = () => new Response('not found', { status: 404 });
  answers.lane = () =>
    new Response(null, {
      status: 402,
      headers: {
        'payment-required': encodePaymentRequiredHeader({
          x402Version: 2,
          resource: { url: lane },
          accepts: [{ ...routeTerms, payTo: '0x1111111111111111111111111111111111111111' }],
        }),
      },
    });
  await expect(refundModelRoutingLane(dataDir, origin, signer.address, deps)).rejects.toThrow(
    /terms the router no longer offers/,
  );
  expect(refunds).toEqual([]);
});

it('fails when the receipt does not match what the channel held', async () => {
  const { dataDir, signer, answers, deps } = await fixture();
  answers.amount = () => '1';
  await expect(refundModelRoutingLane(dataDir, origin, signer.address, deps)).rejects.toThrow();
});

it('fails until the chain shows the refund, naming what the channel still holds', async () => {
  const { dataDir, signer, chain, deps } = await fixture();
  chain.settles = false;
  const failed = refundModelRoutingLane(dataDir, origin, signer.address, deps);
  await expect(failed).rejects.toThrow(/chain does not show the refund/);
  // What the move tells the person: "A refund of $X ... is not confirmed yet."
  await expect(failed).rejects.toMatchObject({ atomic: 700n });
});
