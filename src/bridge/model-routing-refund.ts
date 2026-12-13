import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
} from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { toClientEvmSigner } from '@x402/evm';
import {
  BatchSettlementEvmScheme,
  buildChannelConfig,
  computeChannelId,
  readChannelBalanceAndTotalClaimed,
} from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TypedDataDefinition } from 'viem';
import { buildSiwxHeader, SIWX_CHAIN_ID, SIWX_HEADER } from '../lib/siwx';
import { chainCheckedStorage } from '../router/channel-record';
import { modelChannelDir, modelChannelScope } from '../router/model-channel';
import { offer, payment, settlement, verifyOffer, type RefundDeps } from '../router/model-refund';
import { ROUTE_PAID_PATH } from '../router/decision';
import { RPC_TIMEOUT_MS } from '../router/routing-payer';
import { DepositsLeft } from './eververb-deposits';

/**
 * THE MODEL-ROUTING DEPOSIT, GIVEN BACK BEFORE THE MOVE TO EVERVERB. Each
 * subagent routing decision pays from one channel per wallet and router
 * (`modelChannelScope(origin, 'model-routing')`), and nothing in Tenjin ever
 * refunds it: it was meant to be spent down. EverVerb opens its own, so what
 * this one holds would be stranded. The move refunds it in full, to the router
 * it was opened at, through the SDK's cooperative refund, and waits until the
 * chain shows the channel holds nothing above its claims.
 *
 * The router takes this refund only on the route itself, `POST
 * /api/model-router/route`, before it reads the request, and before it checks
 * whether the model router is on: a signed refund is taken with the router
 * off. The SDK sends GET, so this adapts: its probe is answered from the
 * route's own unpaid 402 with the amount the refund is priced at (0), and its
 * signed refund goes out as POST, with a wallet proof (SIWX) as every refund
 * carries.
 *
 * With the model router off, the route's unpaid call answers 404 and names no
 * terms. Both lanes are priced by one builder (`batchSettlementOption`: the
 * same receiver, token, window and authorizer), so the routing tool lane's
 * unpaid 402 names them instead. Whichever answers, the channel id they make
 * with this lane's salt must be the channel's own, or nothing is signed.
 *
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

const ROUTE = '/api/model-router/route';
const REFUND_TIMEOUT_MS = 20_000;

export type RoutingRefund =
  | { channelId: string; state: 'empty' }
  | { channelId: string; state: 'refunded'; amountAtomic: string; transaction: string };

/** The request body the route reads before it asks for payment; it is never paid for. */
function probeBody() {
  return JSON.stringify({
    schemaVersion: 1,
    jobId: randomUUID(),
    subagentTask: 'refund',
    parentContext: [{ role: 'user', content: 'refund' }],
    consent: true,
    accepts: ['deepseek-flash'],
  });
}

/** The channel ids this wallet has on the model-routing lane at `origin`, from the SDK's own files. */
async function channelIds(dir: string): Promise<`0x${string}`[]> {
  const ids: `0x${string}`[] = [];
  for (const name of await readdir(join(dir, 'client')).catch(() => [] as string[])) {
    const id = /^(0x[0-9a-f]{64})\.json$/.exec(name)?.[1];
    if (id !== undefined) ids.push(id as `0x${string}`);
  }
  return ids.sort();
}

/**
 * Refund every model-routing channel `address` holds money in at `origin`.
 * Resolves with one entry per channel once the chain shows each is empty;
 * throws when one could not be refunded, which leaves it for the next try.
 */
export async function refundModelRoutingLane(
  dataDir: string,
  originUrl: string,
  address: string,
  deps: RefundDeps,
  outer?: AbortSignal,
): Promise<RoutingRefund[]> {
  const origin = new URL(originUrl).origin;
  const directory = modelChannelDir(dataDir, address, 'model-routing', origin);
  const ids = await channelIds(directory);
  if (ids.length === 0) return [];
  if (!deps.readContract || !deps.readChainId) throw new Error('no chain reads are set up');
  const readContract: NonNullable<RefundDeps['readContract']> = deps.readContract;
  const read = (channelId: `0x${string}`) =>
    readChannelBalanceAndTotalClaimed(
      {
        readContract: (args: Parameters<typeof readContract>[0]) =>
          readContract(args, RPC_TIMEOUT_MS),
      } as unknown as Parameters<typeof readChannelBalanceAndTotalClaimed>[0],
      channelId,
    );
  const network = `eip155:${await deps.readChainId(RPC_TIMEOUT_MS)}`;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = new URL(ROUTE, origin).href;
  const salt = modelChannelScope(origin, 'model-routing').salt;
  const results: RoutingRefund[] = [];
  let probe: { raw: PaymentRequired; quote: ReturnType<typeof offer.parse> } | undefined;

  for (const channelId of ids) {
    const [balance, claimed] = await read(channelId);
    if (balance <= claimed) {
      results.push({ channelId, state: 'empty' });
      continue;
    }
    try {
      results.push(await refundOne(channelId, balance));
    } catch (err) {
      // What it holds is known here: the move can say how much is not back yet.
      throw new DepositsLeft(
        `the model-routing refund did not finish: ${err instanceof Error ? err.message : String(err)}`,
        balance - claimed,
      );
    }
  }
  return results;

  async function refundOne(channelId: `0x${string}`, balance: bigint): Promise<RoutingRefund> {
    const signal = outer
      ? AbortSignal.any([outer, AbortSignal.timeout(REFUND_TIMEOUT_MS)])
      : AbortSignal.timeout(REFUND_TIMEOUT_MS);
    // The route's terms, asked once and unpaid: the channel must be the one they make.
    probe ??= await routeTerms(url, fetchImpl, signal);
    const { quote, raw } = probe;
    // Built as the SDK built it when it opened the channel, salt packing included.
    const payer = address.toLowerCase() as `0x${string}`;
    const config = buildChannelConfig(
      { signer: { address: payer }, salt } as unknown as Parameters<typeof buildChannelConfig>[0],
      raw.accepts[0]!,
    );
    if (quote.network !== network || computeChannelId(config, network) !== channelId) {
      throw new Error('the model-routing channel was opened on terms the router no longer offers');
    }
    // As the signed request is parsed: every address lowercase.
    const terms = {
      ...config,
      payer,
      payerAuthorizer: config.payerAuthorizer.toLowerCase() as `0x${string}`,
      receiver: config.receiver.toLowerCase() as `0x${string}`,
      receiverAuthorizer: config.receiverAuthorizer.toLowerCase() as `0x${string}`,
      token: config.token.toLowerCase() as `0x${string}`,
    };
    const signer = await deps.getSigner();
    if (signer.address.toLowerCase() !== payer) throw new Error('another wallet paid it');
    const clientSigner = toClientEvmSigner(
      {
        address: signer.address,
        signTypedData: (message) => {
          signal.throwIfAborted();
          return signer.signTypedData(message as unknown as TypedDataDefinition);
        },
      },
      {
        readContract: (args) => {
          signal.throwIfAborted();
          return readContract(args, RPC_TIMEOUT_MS);
        },
      },
    );
    const storage = chainCheckedStorage(new FileClientChannelStorage({ directory }), async (id) =>
      id === channelId ? balance : (await read(id))[0],
    );
    let receipt: { amountAtomic: string; transaction: string } | undefined;
    await new BatchSettlementEvmScheme(clientSigner, { storage, salt }).refund(url, {
      fetch: async (input, init) => {
        if (input !== url || init?.method !== 'GET')
          throw new Error('Invalid routing refund request');
        signal.throwIfAborted();
        const headers = new Headers(init.headers);
        const header = headers.get('payment-signature');
        // The SDK's probe: the route's own terms, priced as the refund is, at 0.
        if (header === null) {
          const accepts = raw.accepts.map((a) => ({ ...a, amount: '0' }));
          return new Response(null, {
            status: 402,
            headers: { 'payment-required': encodePaymentRequiredHeader({ ...raw, accepts }) },
          });
        }
        const signed = payment.parse(decodePaymentSignatureHeader(header));
        verifyOffer(signed.accepted, terms);
        if (
          signed.accepted.network !== network ||
          BigInt(signed.accepted.amount) !== 0n ||
          signed.payload.type !== 'refund' ||
          signed.payload.amount !== undefined ||
          signed.payload.voucher.channelId !== channelId ||
          computeChannelId(signed.payload.channelConfig, network) !== channelId
        ) {
          throw new Error('Invalid signed routing refund request');
        }
        headers.set(
          SIWX_HEADER,
          await buildSiwxHeader(signer, { baseUrl: origin, chainId: SIWX_CHAIN_ID }),
        );
        const response = await fetchImpl(url, {
          method: 'POST',
          headers,
          redirect: 'error',
          signal,
        });
        try {
          if (response.ok) {
            const rawReceipt = response.headers.get('payment-response');
            if (rawReceipt === null) throw new Error('Missing routing refund settlement');
            const result = settlement.parse(decodePaymentResponseHeader(rawReceipt));
            const state = result.extra.channelState;
            if (
              result.network !== network ||
              result.payer.toLowerCase() !== payer ||
              state.channelId !== channelId ||
              state.balance !== state.totalClaimed ||
              BigInt(result.amount) <= 0n ||
              BigInt(result.amount) !== balance - BigInt(state.balance)
            ) {
              throw new Error('Invalid routing refund settlement');
            }
            receipt = { amountAtomic: result.amount, transaction: result.transaction };
          }
          // The SDK reads the status and headers only.
          return new Response(null, { status: response.status, headers: response.headers });
        } finally {
          void response.body?.cancel().catch(() => undefined);
        }
      },
    });
    if (receipt === undefined) throw new Error('the router gave no refund receipt');
    const [after, claimedAfter] = await read(channelId);
    if (after !== claimedAfter) throw new Error('the chain does not show the refund yet');
    return { channelId, state: 'refunded', ...receipt };
  }
}

/**
 * The route's batch-settlement terms, as sent and as checked: from its own
 * unpaid 402, or, with the model router off (404), from the tool lane's.
 */
async function routeTerms(url: string, fetchImpl: typeof fetch, signal: AbortSignal) {
  const ask = async (target: string, body: string) => {
    const response = await fetchImpl(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal,
    });
    void response.body?.cancel().catch(() => undefined);
    return response;
  };
  let response = await ask(url, probeBody());
  if (response.status === 404) {
    const lane = new URL(ROUTE_PAID_PATH, url).href;
    response = await ask(lane, JSON.stringify({ schemaVersion: 1, warm: true }));
  }
  const header = response.headers.get('payment-required');
  if (response.status !== 402 || header === null) {
    throw new Error(`the model router gave no refund terms (HTTP ${response.status})`);
  }
  const raw = decodePaymentRequiredHeader(header);
  const option = raw.accepts.find((a) => a.scheme === 'batch-settlement');
  if (option === undefined) throw new Error('the model router offers no batch-settlement terms');
  // The refund is the route's, whichever answered.
  const resource = { ...raw.resource, url };
  return { raw: { ...raw, resource, accepts: [option] }, quote: offer.parse(option) };
}
