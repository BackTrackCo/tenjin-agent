import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../context';
import { ModelJobStore, type ModelJob } from './model-job';
import {
  ModelCallFailed,
  ModelWorkerStopped,
  modelCallStop,
  neonPaymentEnd,
  retryableModelCall,
  withModelRetry,
  workerEndText,
} from './model-worker-control';
import {
  neonMinimumJobAtomic,
  NEON_CLASSIFIER_EFFORT,
  NEON_MODEL_MAX_TOKENS,
  NEON_TURN_MAX_TOKENS,
  NEON_WINDOW_MAX_TOKENS,
} from './neon-chat';
import {
  depositAdmitter,
  freshNeonRecord,
  grantNeonRoom,
  neonNextCallNeedAtomic,
  NeonTransport,
  type NeonTransportOptions,
  isSideRequest,
  sameChannel,
  readNeonRecord,
  NEON_VOUCHER_REFUSED,
  neonPaymentNotTaken,
  resolveNeonVoucherCalls,
} from './neon-transport';
import { createLocalSpendAuthorizer } from '../lib/wallet/spend';
import { readSpendSummary, spentOf } from '../lib/spend-ledger';
import {
  VoucherSpend,
  channelDeposit,
  ChannelDepositRefused,
  channelDirectory,
  neonVoucherKey,
  PayeeMismatch,
  unspentInChannel,
} from './neon-seller';
import { NeonRefunds } from './neon-refund';
import { runRefund } from '../commands/refund';
import { MAX_CHANNEL_DEPOSIT_ATOMIC } from './fee';
import { channelConfigOf } from './neon-withdraw';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { appendPaidRecord, reconcilePayments } from './paid';
import type { StreamRead } from './neon-seller';
import type { NeonTerms } from './neon-terms';
import { LIVE_THINKING_EVENT, LIVE_TOOL_EVENT } from './model-stream';

let dir: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A provider row's terms as the door saves them with a job: $3.15 in, $15.75 out per million. */
const TERMS: NeonTerms = {
  rowId: 'row-1',
  label: 'Test Writer',
  url: 'https://seller.example/chat',
  payTo: '0x00000000000000000000000000000000000000aa',
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  model: 'test/model',
  wire: 'chat',
  scheme: 'batch-settlement',
  usage: 'nanogpt',
  inputAtomicPerMillion: '3150000',
  outputAtomicPerMillion: '15750000',
  cacheReadAtomicPerMillion: '157500',
};

async function fixture(limits: Record<string, unknown> = {}) {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'neon-')));
  const data = join(dir, 'data');
  const repo = join(dir, 'repo');
  await mkdir(data);
  await mkdir(join(repo, '.git'), { recursive: true });
  // No consent record and no Neon switch: a Neon job needs neither.
  await writeFile(join(data, 'config.json'), JSON.stringify({ ...limits }));
  const ctx: CommandContext = {
    flags: { json: true, timeout: 30_000 } as CommandContext['flags'],
    dataDir: data,
    io: { stdout: process.stdout, stderr: process.stderr, isTTY: false },
  };
  return { data, repo, ctx };
}

const job = (
  repo: string,
  capAtomic = '1000000',
  terms: NeonTerms | null = TERMS,
  id = '6f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a11',
): ModelJob => ({
  id,
  sessionId: 's',
  turnId: 't',
  callId: 'c',
  root: repo,
  task: 'Write the release notes',
  native: { prompt: 'Write the release notes', subagent_type: 'general-purpose' },
  decision: {
    provider: 'neon',
    ...(terms ? { neonTerms: terms } : {}),
    maxOutputTokens: NEON_TURN_MAX_TOKENS,
  },
  capAtomic,
  state: 'running',
  expiresAt: Date.now() + 60_000,
});

// A turn at or under the window's limit, which carries its own deposit: one paid request. A turn
// over it goes after a call that funds the channel (see 'a deposit before a long turn').
const MESSAGES = {
  model: 'deepseek-flash',
  max_tokens: 16_000,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Write it.' }] }],
};

const REPLY = {
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Release notes.' } }],
  usage: { prompt_tokens: 40, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 8 } },
};

const batchAnswer = (
  over: Partial<{
    status: number;
    text: string;
    ceilingAtomic: bigint;
    costAtomic: bigint;
    depositedAtomic: bigint;
    channel: { payer: string; receiverAuthorizer: string; withdrawDelay: number };
    metered: true;
    ray: string;
    deposit: 'expired' | 'unknown';
    depositRead: { outcome: 'landed' | 'expired' | 'unknown'; ms: number };
    notCharged: true;
    voucherRefused: true;
  }> = {},
) => ({
  status: 200,
  text: JSON.stringify(REPLY),
  ceilingAtomic: 40_000n,
  costAtomic: 7_321n,
  depositedAtomic: 0n,
  ...over,
});

/** A batch payer as a stub: what it posts, what it answers, and what its refund does. */
function withBatch(
  ctx: CommandContext,
  post: (
    body: string,
    signal: AbortSignal,
    room: bigint,
    read?: (response: Response) => Promise<StreamRead>,
    fund?: bigint,
  ) => Promise<ReturnType<typeof batchAnswer>>,
  state: {
    transmitted: boolean;
    signed?: Record<string, unknown>;
    ceilingAtomic?: bigint;
    voucher?: { channelId: string; maxClaimableAtomic: bigint };
  } = { transmitted: false },
  refund: () => Promise<unknown> = async () => ({ success: true, transaction: '0xrefund' }),
  options: Partial<NeonTransportOptions> = {},
) {
  const made: NeonTerms[] = [];
  const batch = {
    post: vi.fn(post),
    refund: vi.fn(refund),
    renew: vi.fn(async () => undefined),
    get transmitted() {
      return state.transmitted;
    },
    get signed() {
      return state.signed;
    },
    get ceilingAtomic() {
      return state.ceilingAtomic;
    },
    get voucher() {
      return state.voucher;
    },
  };
  return {
    batch,
    made,
    transport: new NeonTransport({
      dataDir: ctx.dataDir,
      ctx,
      provider: {} as never,
      authorizer: {} as never,
      batch: (terms) => {
        made.push(terms);
        return batch as never;
      },
      ...options,
    }),
  };
}

const signal = () => new AbortController().signal;

it('posts chat completions to the row, and records the real charge beside the ceiling', async () => {
  const { ctx, repo, data } = await fixture();
  const { batch, made, transport: neon } = withBatch(ctx, async () => batchAnswer());
  const sent = job(repo);
  const message = await neon.messages(sent, MESSAGES, signal());
  expect(message).toMatchObject({ stop_reason: 'end_turn', content: [{ text: 'Release notes.' }] });
  const [body, , room] = batch.post.mock.calls[0]!;
  // The model and the seller are the job's saved terms, and the turn asks for what it asked.
  expect(JSON.parse(body)).toMatchObject({
    model: 'test/model',
    stream: true,
    reasoning_effort: 'low',
    max_tokens: MESSAGES.max_tokens,
  });
  expect(made[0]).toEqual(TERMS);
  // The room of a turn is the person's limit for one call ($1.00 by default), stepped down by the
  // job's ceiling ($1.00 here) and the day: no constant of ours bounds it.
  expect(room).toBe(1_000_000n);
  const record = await readNeonRecord(data, sent.id);
  // The job counts what was charged, not the ceiling the voucher allowed.
  expect(record).toMatchObject({
    spentAtomic: '7321',
    settledAtomic: '7321',
    taskClass: 'writing',
  });
  expect(record!.calls[0]).toMatchObject({
    model: 'test/model',
    quotedAtomic: '40000',
    settledAtomic: '7321',
    settlement: 'settled',
    outputTokens: 12,
    cachedInputTokens: 8,
    systemTokens: 0,
  });
  expect(record!.calls[0]!.messageTokens).toBeGreaterThan(0);
  // The size of the request is kept: a revision's history is at least that big again.
  expect(record!.calls[0]!.bytes).toBe(Buffer.byteLength(body));
  expect(await neonNextCallNeedAtomic(data, sent, TERMS)).toBeGreaterThan(
    neonMinimumJobAtomic(TERMS),
  );
  // The paid ledger names the seller of the saved terms.
  expect(await readFile(join(data, 'paid', 'ledger.jsonl'), 'utf8')).toContain('seller.example');
});

it('keeps the funded channel config the seller named, for a withdrawal that cannot ask it again', async () => {
  const { ctx, repo, data } = await fixture();
  const channel = {
    payer: '0x00000000000000000000000000000000000000c1',
    receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
    withdrawDelay: 900,
  };
  const { transport: neon } = withBatch(ctx, async () => batchAnswer({ channel }));
  await neon.messages(job(repo), MESSAGES, signal());
  expect(
    (
      await new NeonRefunds({
        dataDir: data,
        payer: () => ({ refund: async () => ({}) }),
      }).entries()
    )[0]!.channel,
  ).toEqual({ ...channel, salt: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
});

// Failure caught by review: the channel config was kept only after a paid reply succeeded, so a
// funded first request that got a 503 left a deposit that `tenjin refund` and the timed
// withdrawal could not recover while the seller was offline. It is kept before the payment leaves.
it('keeps the channel config and deposit deadline before sending a paid request', async () => {
  const { ctx, repo, data } = await fixture();
  const account = privateKeyToAccount(generatePrivateKey());
  const secret = 'SECRET-DRAFT-TEXT';
  const bodies: string[] = [];
  const refunds = new NeonRefunds({ dataDir: data, payer: () => ({ refund: async () => ({}) }) });
  let holdBeforeSending: number | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input.clone() : new Request(input, init);
    bodies.push(await request.clone().text());
    if (request.headers.has('payment-signature')) {
      holdBeforeSending = (await refunds.entries())[0]?.holdUntil;
      return new Response('down', { status: 503 });
    }
    return new Response('{}', {
      status: 402,
      headers: {
        'payment-required': encodePaymentRequiredHeader({
          x402Version: 2,
          error: 'payment required',
          resource: { url: TERMS.url, description: '', mimeType: 'application/json' },
          accepts: [
            {
              scheme: 'batch-settlement',
              network: 'eip155:8453',
              amount: '42521',
              asset: TERMS.asset,
              payTo: TERMS.payTo,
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
  const neon = new NeonTransport({
    dataDir: data,
    ctx,
    provider: { getSigner: async () => account } as never,
    authorizer: createLocalSpendAuthorizer({
      dir: data,
      policy: { maxAutoSpendAtomic: 1_000_000n, sessionBudgetAtomic: null, allowlistCreators: [] },
    }),
    fetchImpl,
  });
  const messages = { ...MESSAGES, messages: [{ role: 'user', content: secret }] };
  await expect(neon.messages(job(repo), messages, signal())).rejects.toBeInstanceOf(
    ModelCallFailed,
  );
  // The request that is quoted is the request that is paid: the same body both times.
  expect(bodies[0]).toContain(secret);
  expect(bodies[0]).toBe(bodies[1]);
  const [entry] = await refunds.entries();
  expect(holdBeforeSending).toBeGreaterThan(Date.now());
  expect(entry?.holdUntil).toBe(holdBeforeSending);
  expect(entry!.channel).toEqual({
    salt: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    payer: account.address,
    receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
    withdrawDelay: 900,
  });
});

// Failure caught by review: the door quoted a first draft from an estimate of what Claude Code
// adds around it, and a real first request over that estimate failed right after the yes with no
// way to ask again. The call that does not fit now measures its real request and keeps what it
// needs, so the same worker is asked about at that amount and not at the estimate.
it('measures a first request that does not fit, and asks about it again at that amount', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon, batch } = withBatch(ctx, async () => batchAnswer());
  const big = {
    ...MESSAGES,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(200_000) }] }],
  };
  // Room for the estimate of a small draft and not for the real 200 KB request.
  const small = job(repo, '100000');
  const refused = await neon.messages(small, big, signal()).catch((e: unknown) => e);
  expect((refused as ModelCallFailed).detail).toMatchObject({ cause: 'budget', uncharged: true });
  expect(batch.post).not.toHaveBeenCalled();
  const record = (await readNeonRecord(data, small.id))!;
  const need = BigInt(record.needAtomic!);
  expect(need).toBeGreaterThan(100_000n);
  // The next try is asked about at the measured amount, not at the fixed allowance.
  expect(await neonNextCallNeedAtomic(data, small, TERMS)).toBe(need);
  // The yes grows the same job's room by that amount, and the call then goes out on the same job.
  await grantNeonRoom(data, small.id, need);
  await neon.messages(small, big, signal());
  expect(batch.post).toHaveBeenCalledTimes(1);
  // A call that went through spends the measured need.
  expect((await readNeonRecord(data, small.id))!.needAtomic).toBeUndefined();
});

// Failure caught by review (money): after one approval every later call kept paying past the
// per-call limit. An approval lifts the limit for the room it was given, once.
it('returns to the per-call limit once the approved room is spent', async () => {
  const { ctx, repo, data } = await fixture({ maxAutoSpend: '50000' });
  const rooms: bigint[] = [];
  const { transport: neon } = withBatch(ctx, async (_body, _signal, room) => {
    rooms.push(room);
    return batchAnswer();
  });
  const j = job(repo, '1000000');
  await neon.messages(j, MESSAGES, signal());
  // The person approved 200,000 more room: the next call may use it past the 50,000 limit.
  await grantNeonRoom(data, j.id, 200_000n);
  await neon.messages(j, MESSAGES, signal());
  expect(rooms[1]).toBeGreaterThan(50_000n);
  // Once that approval is spent, the next call is held to the limit again.
  const path = join(data, 'model-jobs', `${j.id}.neon.json`);
  const kept = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...kept, approvedSpentAtomic: kept.grantedAtomic }));
  await neon.messages(j, MESSAGES, signal());
  expect(rooms[2]).toBe(50_000n);
});

// The same rule for the day's budget: an approval lifts it for the room it was given, once, and the
// call after it is fitted to what the day has left again.
it('fits a call to the day budget again once the approved room is spent', async () => {
  const { ctx, repo, data } = await fixture({ sessionBudget: '60000' });
  const rooms: bigint[] = [];
  const { transport: neon } = withBatch(ctx, async (_body, _signal, room) => {
    rooms.push(room);
    return batchAnswer();
  });
  const j = job(repo, '1000000');
  await neon.messages(j, MESSAGES, signal());
  await grantNeonRoom(data, j.id, 200_000n);
  await neon.messages(j, MESSAGES, signal());
  expect(rooms[1]).toBeGreaterThan(60_000n);
  const path = join(data, 'model-jobs', `${j.id}.neon.json`);
  const kept = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...kept, approvedSpentAtomic: kept.grantedAtomic }));
  await neon.messages(j, MESSAGES, signal());
  expect(rooms[2]).toBeLessThanOrEqual(60_000n);
});

// A payee the person has not allowed is known before any request: nothing is sent to be quoted.
it('sends nothing at all to a seller the allowlist does not name', async () => {
  const { ctx, repo } = await fixture({ allowlistCreators: ['somebody.else'] });
  const { transport: neon, batch } = withBatch(ctx, async () => batchAnswer());
  const refused = await neon.messages(job(repo), MESSAGES, signal()).catch((e: unknown) => e);
  expect((refused as ModelCallFailed).detail).toMatchObject({ cause: 'budget', uncharged: true });
  expect(batch.post).not.toHaveBeenCalled();
});

// A 402 to a paid request is the seller's word, not proof: the call stays counted against the job's
// ceiling, and the deposit authorization it signed goes to the paid record that
// `tenjin payments reconcile` reads, with the time after which the chain can prove it unused.
it('keeps a call the seller answered 402 uncharged-unproven: counted, with its authorization on record', async () => {
  const { ctx, repo, data } = await fixture();
  const account = privateKeyToAccount(generatePrivateKey());
  const signatures: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input.clone() : new Request(input, init);
    const signed = request.headers.get('payment-signature');
    if (signed) signatures.push(signed);
    if (signed)
      return new Response('{"error":{"message":"payment was not accepted"}}', { status: 402 });
    return new Response('{}', {
      status: 402,
      headers: {
        'payment-required': encodePaymentRequiredHeader({
          x402Version: 2,
          error: 'payment required',
          resource: { url: TERMS.url, description: '', mimeType: 'application/json' },
          accepts: [
            {
              scheme: 'batch-settlement',
              network: 'eip155:8453',
              amount: '42521',
              asset: TERMS.asset,
              payTo: TERMS.payTo,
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
  const neon = new NeonTransport({
    dataDir: data,
    ctx,
    provider: { getSigner: async () => account } as never,
    authorizer: createLocalSpendAuthorizer({
      dir: data,
      policy: { maxAutoSpendAtomic: 1_000_000n, sessionBudgetAtomic: null, allowlistCreators: [] },
    }),
    fetchImpl,
  });
  const j = job(repo);
  const failed = await neon.messages(j, MESSAGES, signal()).catch((e: unknown) => e);
  // Never marked uncharged: a voucher left the process.
  expect((failed as ModelCallFailed).detail).not.toMatchObject({ uncharged: true });
  const record = (await readNeonRecord(data, j.id))!;
  expect(BigInt(record.spentAtomic)).toBeGreaterThan(0n);
  expect(record.calls[0]).toMatchObject({ ok: false, settlement: 'unknown' });
  expect(record.calls[0]!.resolvesAt).toBeGreaterThan(Date.now());
  const rows = (await readFile(join(data, 'paid', 'ledger.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(rows.at(-1)).toMatchObject({
    settlement: 'unknown',
    payer: account.address,
    authorization: { from: account.address, asset: TERMS.asset, network: TERMS.network },
  });
  expect(rows.at(-1).authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);

  // A voucher is a claim with no expiry and no nonce: any one above what was claimed and within the
  // channel's balance is claimable, the highest first, and a lower later one does not void it. A
  // deposit into the same channel would put funds in its reach. The channel is retired: its record
  // stays for the refund and the withdrawal, and the next call signs for a channel of its own.
  const channelsSigned = () => [
    ...new Set(
      signatures.map(
        (header) =>
          (decodePaymentSignatureHeader(header).payload as { voucher: { channelId: string } })
            .voucher.channelId,
      ),
    ),
  ];
  const first = channelsSigned();
  expect(first).toHaveLength(1);
  await neon.messages(j, MESSAGES, signal()).catch(() => undefined);
  const both = channelsSigned();
  expect(both).toHaveLength(2);
  expect(both[1]).not.toBe(both[0]);
  const journal = await new NeonRefunds({
    dataDir: data,
    payer: () => ({ refund: async () => ({}) }),
  }).entries();
  // Both calls left a voucher unsettled, so both channels are retired: the first with the SDK's own
  // salt (none is kept), the second with the salt it was opened with, each with its saved config so
  // the refund and the withdrawal reach it. The next call opens a third.
  const retired = journal.filter((entry) => entry.retired);
  expect(retired).toHaveLength(2);
  expect(journal.every((entry) => entry.retired)).toBe(true);
  const [one, two] = retired;
  expect(one!.salt).toMatch(/^0x[0-9a-f]{64}$/);
  expect(two!.salt).not.toBe(one!.salt);
  expect(one!.channel).toMatchObject({ payer: account.address, withdrawDelay: 900 });
  expect(two!.salt).toMatch(/^0x[0-9a-f]{64}$/);
  expect(two!.channel).toMatchObject({ salt: two!.salt });
  await neon.messages(j, MESSAGES, signal()).catch(() => undefined);
  expect(channelsSigned()).toHaveLength(3);
});

// The records an older build left: its channel has a voucher that was never settled, and the next
// call must not deposit into it. This machine's own channel is in this state.
it('retires a channel whose earlier job left a voucher unsettled, before the next call pays on it', async () => {
  const { ctx, repo, data } = await fixture();
  const refunds = new NeonRefunds({ dataDir: data, payer: () => ({ refund: async () => ({}) }) });
  const { salt } = await refunds.open('old-job', TERMS);
  await refunds.saveChannel(TERMS, salt, {
    payer: '0x00000000000000000000000000000000000000c1',
    receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
    withdrawDelay: 900,
  });
  await mkdir(join(data, 'model-jobs'), { recursive: true });
  await writeFile(
    join(data, 'model-jobs', 'old-job.neon.json'),
    JSON.stringify({
      ...freshNeonRecord('old-job', 1),
      calls: [
        {
          n: 1,
          at: 1,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          maxTokens: 1024,
          quotedAtomic: '16222',
          settledAtomic: null,
          settlement: 'unknown',
          ok: false,
          ms: 1,
        },
      ],
    }),
  );
  const { transport: neon } = withBatch(ctx, async () => batchAnswer());
  await neon.messages(job(repo), MESSAGES, signal());
  const journal = await refunds.entries();
  expect(journal).toHaveLength(2);
  const old = journal.find((entry) => entry.retired)!;
  expect(old.jobIds).toEqual(['old-job']);
  expect(old.channel).toMatchObject({ withdrawDelay: 900 });
  const fresh = journal.find((entry) => !entry.retired)!;
  expect(fresh.salt).toMatch(/^0x[0-9a-f]{64}$/);
  expect(fresh.jobIds).toEqual(['6f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a11']);
});

// A record or a journal that exists and cannot be read is never treated as empty and written over:
// a call is refused with nothing sent, a grant is refused, and the files stay as they were.
it('refuses a call and a grant over a record or a journal it cannot read, and keeps both files', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon, batch } = withBatch(ctx, async () => batchAnswer());
  const j = job(repo);
  await mkdir(join(data, 'model-jobs'), { recursive: true });
  const record = join(data, 'model-jobs', `${j.id}.neon.json`);
  await writeFile(record, '{"version":1,"jobId"');
  await expect(neon.messages(j, MESSAGES, signal())).rejects.toThrow(/cannot be read/);
  await expect(grantNeonRoom(data, j.id, 1_000n)).rejects.toThrow(/cannot be read/);
  expect(await readFile(record, 'utf8')).toBe('{"version":1,"jobId"');
  await rm(record);
  const journal = join(data, 'neon-channels.json');
  const oversized = JSON.stringify({ version: 1, channels: [], pad: 'x'.repeat(8_100_000) });
  await writeFile(journal, oversized);
  await expect(neon.messages(j, MESSAGES, signal())).rejects.toThrow(/cannot be read/);
  expect(batch.post).not.toHaveBeenCalled();
  expect(await readFile(journal, 'utf8')).toBe(oversized);
});

// Live run 2026-12-09: a voucher-only turn of 39,000 tokens ran 451 s, past the seller's 330 s
// window, and settled at its usage. So the product's own turn asks up to the model's limit: the
// window holds only a turn that carries its own deposit.
it('sends a product turn over the window as a voucher where the channel holds it', async () => {
  const { ctx, repo } = await fixture({ maxAutoSpend: '1000000' });
  const long = { ...MESSAGES, max_tokens: 27_000 };
  const product = withBatch(
    ctx,
    async () => batchAnswer({ depositedAtomic: 0n }),
    undefined,
    undefined,
    // A channel that already holds the turn: it goes as a voucher, with no funding call.
    { unspent: async () => 1_000_000n },
  );
  await product.transport.messages(job(repo), long, signal());
  expect(product.batch.post).toHaveBeenCalledTimes(1);
  expect(JSON.parse(product.batch.post.mock.calls[0]![0]).max_tokens).toBe(27_000);
  expect(NEON_TURN_MAX_TOKENS).toBe(NEON_MODEL_MAX_TOKENS);
  // What the probe prints of the call: no deposit, so a voucher only.
  expect(product.transport.paidCalls).toMatchObject([{ n: 1, depositedAtomic: 0n }]);
});

// Owner decision on the review (option b): the spend hold of a call lives as long as its stream.
it("renews the call's spend hold at each chunk its stream sends", async () => {
  const { ctx, repo } = await fixture();
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
    ': keep-alive\n\n',
    'data: {"choices":[{"delta":{"content":" there"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const { batch, transport: neon } = withBatch(ctx, async (_body, _signal, _room, read) => {
    const bytes = new TextEncoder();
    await read!(
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(bytes.encode(chunk));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    return batchAnswer();
  });
  await neon.messages(job(repo), MESSAGES, signal());
  // Once before the request, once at the response, and at each chunk, keep-alives included.
  expect(batch.renew.mock.calls.length).toBeGreaterThanOrEqual(2 + chunks.length);
});

it('sends the effort the door saved with the job', async () => {
  const { ctx, repo } = await fixture();
  const { batch, transport: neon } = withBatch(ctx, async () => batchAnswer());
  const sent = job(repo);
  sent.decision.neonEffort = 'medium';
  await neon.messages(sent, MESSAGES, signal());
  expect(JSON.parse(batch.post.mock.calls[0]![0])).toMatchObject({ reasoning_effort: 'medium' });
});

it('steps a turn down to the daily budget that is left, and sends none when the floor does not fit', async () => {
  const { ctx, repo } = await fixture({ sessionBudget: '50000' });
  const { batch, transport: neon } = withBatch(ctx, async () => batchAnswer());
  await neon.messages(job(repo), MESSAGES, signal());
  const sent = JSON.parse(batch.post.mock.calls[0]![0]);
  // $0.05 buys under 3,200 output tokens at $15.75 per million.
  expect(sent.max_tokens).toBeLessThan(3_200);
  expect(sent.max_tokens).toBeGreaterThanOrEqual(1_024);
  await writeFile(join(ctx.dataDir, 'config.json'), JSON.stringify({ sessionBudget: '1000' }));
  const none = await neon
    .messages(
      job(repo, '1000000', TERMS, '7f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a12'),
      MESSAGES,
      signal(),
    )
    .catch((error: unknown) => error);
  expect((none as ModelCallFailed).detail).toMatchObject({ cause: 'budget', uncharged: true });
  expect(batch.post).toHaveBeenCalledTimes(1);
});

it('never sends a turn the job ceiling cannot hold, and never a job with no seller terms', async () => {
  const { ctx, repo } = await fixture();
  const { batch, transport: neon } = withBatch(ctx, async () => batchAnswer());
  const failure = await neon
    .messages(job(repo, '500'), MESSAGES, signal())
    .catch((e: unknown) => e);
  expect((failure as ModelCallFailed).detail).toMatchObject({ cause: 'budget', uncharged: true });
  const bare = await neon
    .messages(job(repo, '1000000', null), MESSAGES, signal())
    .catch((e: unknown) => e);
  expect((bare as ModelCallFailed).detail).toMatchObject({ uncharged: true });
  expect(batch.post).not.toHaveBeenCalled();
});

it('does not try a batch call again once a voucher was sent, and may where none was', async () => {
  const { ctx, repo } = await fixture();
  const sentVoucher = withBatch(ctx, async () => batchAnswer({ status: 502 }), {
    transmitted: true,
  });
  const failure = await withModelRetry(
    () => sentVoucher.transport.messages(job(repo), MESSAGES, signal()),
    signal(),
    () => undefined,
    async () => undefined,
  ).catch((error: unknown) => error);
  expect(retryableModelCall(failure)).toBe(false);
  expect(sentVoucher.batch.post).toHaveBeenCalledTimes(1);
  const unsent = withBatch(
    ctx,
    async () => {
      throw new Error('network down');
    },
    { transmitted: false },
  );
  const again = await unsent.transport
    .messages(job(repo), MESSAGES, signal())
    .catch((error: unknown) => error);
  expect((again as ModelCallFailed).detail).toMatchObject({ uncharged: true });
});

// Failure caught: a seller that names another payee than its row got the first voucher. The
// payer signs nothing, the call is proven unpaid, and it ends the job as a budget end.
it('ends the job with nothing signed when the live 402 names another payee than the row', async () => {
  const { ctx, repo } = await fixture();
  const { batch, transport: neon } = withBatch(
    ctx,
    async () => {
      throw new PayeeMismatch(TERMS.payTo, ['0x00000000000000000000000000000000DeaDBeef']);
    },
    { transmitted: false },
  );
  const failure = await withModelRetry(
    () => neon.messages(job(repo), MESSAGES, signal()),
    signal(),
    () => undefined,
    async () => undefined,
  ).catch((error: unknown) => error);
  expect((failure as ModelCallFailed).detail).toMatchObject({ cause: 'budget', uncharged: true });
  expect(batch.post).toHaveBeenCalledTimes(1);
});

// Failure caught: a turn that spent its whole cap on thought wrote nothing, and sending it again
// would spend the same again. The call stays recorded at its charge.
it('ends the job charged and with no answer, with no second try, when a turn writes nothing', async () => {
  const { ctx, repo, data } = await fixture();
  const empty = JSON.stringify({
    choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null } }],
    usage: { prompt_tokens: 40, completion_tokens: 16_000 },
  });
  const { batch, transport: neon } = withBatch(ctx, async () => batchAnswer({ text: empty }));
  const sent = job(repo);
  const failure = await withModelRetry(
    () => neon.messages(sent, MESSAGES, signal()),
    signal(),
    () => undefined,
    async () => undefined,
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ stop: { kind: 'provider_limit', reason: 'output_limit' } });
  expect(batch.post).toHaveBeenCalledTimes(1);
  // The charge counts in the job and stays recorded as a call with no answer.
  const record = await readNeonRecord(data, sent.id);
  expect(record).toMatchObject({ spentAtomic: '7321' });
  expect(record!.calls[0]).toMatchObject({ ok: false });
  // The result and the progress view say it: charged, no answer, not sent again.
  expect(workerEndText('output_limit', 'neon')).toMatch(/charged.*daily budget.*not sent again/);
});

it('keeps a call raw reply and request only when asked, and never the system prompt text', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon } = withBatch(ctx, async () => batchAnswer());
  const sent = job(repo);
  await neon.messages(sent, { ...MESSAGES, system: 'SECRET-SYSTEM-PROMPT' }, signal());
  await expect(
    readFile(join(data, 'model-jobs', `${sent.id}.neon-raw`, 'call-1.request.json'), 'utf8'),
  ).rejects.toThrow();
  vi.stubEnv('TENJIN_NEON_CAPTURE', '1');
  const second = job(repo, '1000000', TERMS, '7f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a12');
  await neon.messages(second, { ...MESSAGES, system: 'SECRET-SYSTEM-PROMPT' }, signal());
  const kept = join(data, 'model-jobs', `${second.id}.neon-raw`);
  const request = await readFile(join(kept, 'call-1.request.json'), 'utf8');
  expect(request).not.toContain('SECRET-SYSTEM-PROMPT');
  expect(JSON.parse(request).messages[0]).toMatchObject({ role: 'system', content: { bytes: 22 } });
});

// Owner ruling (A1igator): a Neon channel gets $0.25 at a time, as the routing channel does, and
// more only where one turn needs more, up to the person's limit for one call (stepped down by the
// job's ceiling and the day's budget). The seller's own minimum is met.
it('deposits $0.25 at a time, more only for a turn that needs more, inside the room', async () => {
  const admitted: bigint[] = [];
  const admit = async (amount: bigint) => void admitted.push(amount);
  const at = (currentBalance: string, extra: Record<string, unknown> = {}) => ({
    minimumDepositAmount: '40000',
    currentBalance,
    capAtomic: 1_000_000n,
    ...extra,
  });
  // The routing channel's own top-up size.
  expect(MAX_CHANNEL_DEPOSIT_ATOMIC).toBe(250_000n);
  expect(await channelDeposit(at('0'), admit)).toBe(250_000n);
  expect(admitted).toEqual([250_000n]);
  // A channel part full gets the same $0.25, and a nearly full one only what its room leaves.
  expect(await channelDeposit(at('400000'), admit)).toBe(250_000n);
  expect(await channelDeposit(at('900000'), admit)).toBe(100_000n);
  // A turn whose ceiling needs $0.60 more than the channel holds gets $0.60.
  expect(await channelDeposit(at('0', { minimumDepositAmount: '600000' }), admit)).toBe(600_000n);
  // A funding call puts in what the long turn after it needs, never past the room.
  expect(await channelDeposit(at('0', { wantAtomic: 700_000n }), admit)).toBe(700_000n);
  expect(await channelDeposit(at('0', { wantAtomic: 1_500_000n }), admit)).toBe(1_000_000n);
  // A room under $0.25 (a low limit for one call) gives what the room leaves.
  expect(await channelDeposit(at('0', { capAtomic: 100_000n }), admit)).toBe(100_000n);
  // The SDK's own ceiling on a deposit is kept, and a call the room cannot cover is refused.
  expect(await channelDeposit(at('0', { maxDeposit: '90000' }), admit)).toBe(90_000n);
  await expect(channelDeposit(at('980000'), admit)).rejects.toThrow(/limit for one call/);
  // The seller's minimum ($0.01 in its 402 on 2026-12-09) is met, or the call is refused.
  const small = (capAtomic: bigint) => ({
    minimumDepositAmount: '1000',
    currentBalance: '0',
    capAtomic,
    sellerMinimumAtomic: 10_000n,
  });
  expect(await channelDeposit(small(10_000n), admit)).toBe(10_000n);
  await expect(channelDeposit(small(8_000n), admit)).rejects.toThrow(
    /seller takes a deposit of at least \$0\.01/,
  );
  await expect(channelDeposit(small(1_000_000n), async () => 5_000n)).rejects.toBeInstanceOf(
    ChannelDepositRefused,
  );
  // A deposit over the person's limits stops before it is signed.
  await expect(
    channelDeposit({ minimumDepositAmount: '1', currentBalance: '0', capAtomic: 1n }, async () => {
      throw new Error('over limits');
    }),
  ).rejects.toThrow('over limits');
});

// Failure caught by the first live follow-up: a job's end refunded the channel, so its next call
// had to deposit again, but the cap was held against the channel's whole balance, which keeps what
// was charged in earlier jobs (3.93 USD in the live channel) and so sat far above the 0.50 cap
// with nothing in the channel. Every later deposit was refused and the revision never ran.
it('bounds the deposit by what is unspent in the channel, not by its whole balance', async () => {
  const drained = {
    currentBalance: '3930826',
    clientContext: { chargedCumulativeAmount: '3930826', totalClaimed: '3930826' },
  };
  expect(unspentInChannel(drained)).toBe(0n);
  const admit = async () => undefined;
  expect(
    await channelDeposit(
      {
        minimumDepositAmount: '40000',
        currentBalance: unspentInChannel(drained).toString(),
        capAtomic: 500_000n,
      },
      admit,
    ),
  ).toBe(250_000n);
  // A channel that still holds 100,000 unspent tops up to the room only; the claimed amount never
  // counts as unspent, and a record that shows more charged than the balance reads as empty.
  expect(
    unspentInChannel({
      currentBalance: '4030826',
      clientContext: { chargedCumulativeAmount: '3930826', totalClaimed: '3900000' },
    }),
  ).toBe(100_000n);
  expect(
    unspentInChannel({ currentBalance: '1', clientContext: { chargedCumulativeAmount: '5' } }),
  ).toBe(0n);
  // The balance alone is the unspent amount for a channel with no charge on record.
  expect(unspentInChannel({ currentBalance: '90000' })).toBe(90_000n);
});

it('reads a refused deposit through the error that wraps it, and keeps why a call was not sent', async () => {
  const { ctx, repo, data } = await fixture();
  const wrapped = withBatch(
    ctx,
    async () => {
      throw new Error('Failed to create payment payload', {
        cause: new ChannelDepositRefused(
          'The channel already holds what your limit for one call allows, and this call needs more',
        ),
      });
    },
    { transmitted: false },
  );
  const sent = job(repo);
  const failure = await wrapped.transport
    .messages(sent, MESSAGES, signal())
    .catch((e: unknown) => e);
  // A refused deposit is a budget end, not a failure to retry, and says why.
  expect((failure as ModelCallFailed).detail).toMatchObject({ cause: 'budget', uncharged: true });
  expect((failure as ModelCallFailed).message).toContain('limit for one call');
  expect((await readNeonRecord(data, sent.id))!.notSent[0]).toContain('call 1 not sent');
});

// Failure caught by review: the deposit always filled the channel to its 0.50 USD cap and was
// admitted as one automatic payment, so a call that fit the job was refused whenever the per-call
// limit was under 0.50, or the day's budget had less than that left (`POLICY_REFUSED deposit
// 500000`). The deposit is now the most the limits admit, never above the call's room and never
// below what the call itself needs, and a call that cannot fit is refused with the reason and
// nothing signed.
describe('the size of a channel deposit', () => {
  const CAP = 1_000_000n;
  const needs = (minimumDepositAmount: string) => ({
    minimumDepositAmount,
    currentBalance: '0',
    capAtomic: CAP,
  });
  const admits =
    (limit: bigint | undefined, seen: bigint[] = []) =>
    async (amount: bigint) => {
      seen.push(amount);
      return limit !== undefined && amount > limit ? limit : undefined;
    };

  it('puts in $0.25 when the limits admit it', async () => {
    const seen: bigint[] = [];
    expect(await channelDeposit(needs('40000'), admits(undefined, seen))).toBe(250_000n);
    expect(seen).toEqual([250_000n]);
  });

  it('shrinks to a per-call limit under it, and the limits see the amount that is signed', async () => {
    const seen: bigint[] = [];
    expect(await channelDeposit(needs('40000'), admits(150_000n, seen))).toBe(150_000n);
    // The first ask is refused down to the limit, the amount that is signed is admitted again.
    expect(seen).toEqual([250_000n, 150_000n]);
  });

  it('shrinks to what a low day budget has left', async () => {
    expect(await channelDeposit(needs('40000'), admits(200_000n))).toBe(200_000n);
  });

  it('never goes below the seller minimum for the call: it is refused, with the reason, before anything is signed', async () => {
    const seen: bigint[] = [];
    await expect(channelDeposit(needs('250000'), admits(200_000n, seen))).rejects.toThrow(
      /spend limits admit .* at most/,
    );
    await expect(channelDeposit(needs('250000'), admits(200_000n))).rejects.toBeInstanceOf(
      ChannelDepositRefused,
    );
    // Limits that keep refusing the amount they named are the same refusal, never a deposit.
    await expect(
      channelDeposit(needs('1'), async (amount) => (amount > 1n ? amount - 1n : 0n)),
    ).rejects.toBeInstanceOf(ChannelDepositRefused);
    // A limit of nothing is the same refusal.
    await expect(channelDeposit(needs('1'), admits(0n))).rejects.toBeInstanceOf(
      ChannelDepositRefused,
    );
  });
});

describe('the limits a deposit meets', () => {
  const TARGET = 'seller.example';
  const policy = (over: Record<string, unknown>) => ({
    maxAutoSpendAtomic: 1_000_000n,
    sessionBudgetAtomic: 5_000_000n,
    allowlistCreators: [],
    ...over,
  });

  it('admits a whole deposit inside the limits, and names the most the limits admit otherwise', async () => {
    const { data } = await fixture();
    const admit = depositAdmitter({ dataDir: data, policy: policy({}) as never, creator: TARGET });
    expect(await admit(500_000n)).toBeUndefined();
    // A per-call limit of 0.30 admits 0.30.
    const tight = depositAdmitter({
      dataDir: data,
      policy: policy({ maxAutoSpendAtomic: 300_000n }) as never,
      creator: TARGET,
    });
    expect(await tight(500_000n)).toBe(300_000n);
    expect(await tight(300_000n)).toBeUndefined();
    // A day's budget with 0.20 left, after 0.25 of 0.45 was spent, admits 0.20.
    const authorizer = createLocalSpendAuthorizer({ dir: data, policy: policy({}) as never });
    await authorizer.commit(undefined, 250_000n, { mode: 'automatic' });
    const low = depositAdmitter({
      dataDir: data,
      policy: policy({ sessionBudgetAtomic: 450_000n }) as never,
      creator: TARGET,
    });
    expect(await low(500_000n)).toBe(200_000n);
  });

  it('still refuses a payee the person has not allowed, for any amount', async () => {
    const { data } = await fixture();
    const admit = depositAdmitter({
      dataDir: data,
      policy: policy({ allowlistCreators: ['someone-else.example'] }) as never,
      creator: TARGET,
    });
    await expect(admit(1n)).rejects.toThrow();
  });
});

it('counts every voucher against the daily budget, a pre-funded channel included, at its real charge', async () => {
  const { data } = await fixture();
  const policy = {
    maxAutoSpendAtomic: 250_000n,
    sessionBudgetAtomic: 280_000n,
    allowlistCreators: [],
  };
  const authorizer = createLocalSpendAuthorizer({ dir: data, policy });
  const spentNow = async () => {
    const ledger = await readSpendSummary(data);
    return ledger === null ? 0n : spentOf(ledger);
  };
  const first = new VoucherSpend(authorizer, 'seller.example', 'call-1');
  expect(await first.before(40_000n)).toBeUndefined();
  await first.settle(7_321n, 40_000n, true);
  expect(await spentNow()).toBe(7_321n);
  // A call whose voucher was sent and never answered stays counted at its ceiling.
  const lost = new VoucherSpend(authorizer, 'seller.example', 'call-2');
  await lost.before(40_000n);
  await lost.settle(undefined, 40_000n, true);
  expect(await spentNow()).toBe(47_321n);
  // A call that signed nothing gives its reservation back.
  const unsent = new VoucherSpend(authorizer, 'seller.example', 'call-3');
  await unsent.before(40_000n);
  await unsent.settle(undefined, 40_000n, false);
  expect(await spentNow()).toBe(47_321n);
  expect(
    await new VoucherSpend(authorizer, 'seller.example', 'call-4').before(260_000n),
  ).toMatchObject({ abort: true });
  expect(
    await new VoucherSpend(authorizer, 'seller.example', 'call-5').before(250_000n),
  ).toMatchObject({ abort: true });
});

// ---- The job-end refund, and the refund after the provider row changes ----

it('asks the seller for the channel remainder when a run ends, and keeps a failed refund on record', async () => {
  const { ctx, repo, data } = await fixture();
  const ok = withBatch(ctx, async () => batchAnswer());
  const sent = job(repo);
  await ok.transport.withInferenceRun(sent.id, signal(), (t) =>
    t.messages(sent, MESSAGES, signal()),
  );
  expect(ok.batch.refund).toHaveBeenCalledTimes(1);
  const done = await new NeonRefunds({ dataDir: data, payer: () => ok.batch }).entries();
  expect(done).toMatchObject([{ state: 'refunded', terms: { payTo: TERMS.payTo } }]);

  // A seller that does not answer leaves the channel on record as failed, never as lost.
  const second = await fixture();
  const failing = withBatch(
    second.ctx,
    async () => batchAnswer(),
    { transmitted: false },
    async () => {
      throw new Error('Refund probe expected 402, got 503');
    },
  );
  const next = job(second.repo);
  await failing.transport.withInferenceRun(next.id, signal(), (t) =>
    t.messages(next, MESSAGES, signal()),
  );
  expect(
    await new NeonRefunds({ dataDir: second.data, payer: () => failing.batch }).entries(),
  ).toMatchObject([{ state: 'failed', note: expect.stringContaining('503') }]);
});

// Failure caught: a refund that looked the provider up again after the catalog row changed would
// go to another payee, and a failed lookup would strand the money. It uses the saved terms.
// Failure caught by review: the job's result waited for its channel refund, with no bound. The end
// of a run now gives the refund a short signal, and a refund that does not finish in it stays on
// record while the result is delivered.
it('delivers a run result even when the channel refund never answers', async () => {
  const { ctx, repo, data } = await fixture();
  const stop = new AbortController();
  const hanging = new NeonTransport({
    dataDir: ctx.dataDir,
    ctx,
    provider: {} as never,
    authorizer: {} as never,
    closeSignal: () => stop.signal,
    batch: () =>
      ({
        post: async () => batchAnswer(),
        refund: () => new Promise(() => undefined),
        transmitted: false,
      }) as never,
  });
  const sent = job(repo);
  const run = hanging.withInferenceRun(sent.id, signal(), (t) =>
    t.messages(sent, MESSAGES, signal()),
  );
  await vi.waitFor(async () => expect(await readNeonRecord(data, sent.id)).not.toBeNull());
  stop.abort();
  await expect(run).resolves.toMatchObject({ stop_reason: 'end_turn' });
  const refunds = await new NeonRefunds({
    dataDir: data,
    payer: () => ({ refund: async () => ({}) }),
  }).entries();
  expect(refunds[0]).toMatchObject({ state: 'failed' });
});

it('refunds after the provider row changes, from the terms the job was paid under, with no lookup', async () => {
  const { ctx, repo, data } = await fixture();
  const refundsAt: NeonTerms[] = [];
  const first = withBatch(
    ctx,
    async () => batchAnswer(),
    { transmitted: false },
    async () => {
      throw new Error('the seller was unreachable');
    },
  );
  const sent = job(repo);
  await first.transport.withInferenceRun(sent.id, signal(), (t) =>
    t.messages(sent, MESSAGES, signal()),
  );
  // `tenjin refund` is built from the journal alone: it never reads the catalog, so a row that
  // now names another seller changes nothing.
  const retry = new NeonRefunds({
    dataDir: data,
    payer: (terms) => {
      refundsAt.push(terms);
      return { refund: async () => ({ success: true, transaction: '0xback', amount: '9000' }) };
    },
  });
  const after = await retry.retry();
  expect(refundsAt).toEqual([TERMS]);
  expect(after).toMatchObject([
    { state: 'refunded', refundedAtomic: '9000', transaction: '0xback' },
  ]);
  // Nothing is asked twice once it is refunded.
  await retry.retry();
  expect(refundsAt).toHaveLength(1);
});

it('keeps a seller and payee that differ in separate channel records', async () => {
  const { data } = await fixture();
  const refunds = new NeonRefunds({
    dataDir: data,
    payer: () => ({ refund: async () => ({ success: true }) }),
  });
  await refunds.open('job-a', TERMS);
  await refunds.open('job-b', { ...TERMS, payTo: '0x00000000000000000000000000000000000000bb' });
  await refunds.open('job-c', TERMS);
  const entries = await refunds.entries();
  expect(entries).toHaveLength(2);
  expect(entries.find((e) => e.terms.payTo === TERMS.payTo)!.jobIds).toEqual(['job-a', 'job-c']);
});

const JOB_B = '7f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a12';

// Failure caught: the end of one job emptied a channel that another Neon job of the same payer,
// seller and payee was still paying on, so that job's next call met an empty channel. The last
// job to end does the refund, and a job whose runner is gone never holds one back.
it('sends no refund when the first of two jobs on one channel ends, and one when the second ends', async () => {
  const { ctx, repo, data } = await fixture();
  const store = new ModelJobStore(data);
  const a = job(repo);
  const b = job(repo, '1000000', TERMS, JOB_B);
  // Both runners are alive: each holds its job's runner lock, as an accepted job does.
  const lockA = await store.holdRunner(a.id);
  const lockB = await store.holdRunner(b.id);
  const first = withBatch(ctx, async () => batchAnswer());
  const second = withBatch(ctx, async () => batchAnswer());
  const secondRun = second.transport.withInferenceRun(b.id, signal(), async (t) => {
    await t.messages(b, MESSAGES, signal());
    // Job A ends while B still runs on the same channel.
    await first.transport.withInferenceRun(a.id, signal(), (t2) =>
      t2.messages(a, MESSAGES, signal()),
    );
    expect(first.batch.refund).not.toHaveBeenCalled();
  });
  await secondRun;
  lockA();
  // B was the last to end: its end sent the one refund, and A's end sent none.
  expect(first.batch.refund).not.toHaveBeenCalled();
  expect(second.batch.refund).toHaveBeenCalledTimes(1);
  lockB();
  const entries = await new NeonRefunds({ dataDir: data, payer: () => first.batch }).entries();
  expect(entries).toMatchObject([
    { state: 'refunded', ended: expect.arrayContaining([a.id, b.id]) },
  ]);
});

it('refunds at the second end even while the first job runner still holds its lock', async () => {
  const { ctx, repo, data } = await fixture();
  const store = new ModelJobStore(data);
  const a = job(repo);
  const b = job(repo, '1000000', TERMS, JOB_B);
  const lockA = await store.holdRunner(a.id);
  const lockB = await store.holdRunner(b.id);
  const one = withBatch(ctx, async () => batchAnswer());
  const two = withBatch(ctx, async () => batchAnswer());
  // A sends and ends while B runs (B has sent too, so the channel has two jobs on it).
  await two.transport.messages(b, MESSAGES, signal());
  await one.transport.withInferenceRun(a.id, signal(), (t) => t.messages(a, MESSAGES, signal()));
  expect(one.batch.refund).not.toHaveBeenCalled();
  // Both end together: A's lock is not yet released (the store releases it after the run), but A
  // is marked ended, so B's end sees no other job and refunds.
  await two.transport.withInferenceRun(b.id, signal(), (t) => t.messages(b, MESSAGES, signal()));
  expect(two.batch.refund).toHaveBeenCalledTimes(1);
  lockA();
  lockB();
});

it('does not let a stale job record hold a refund back', async () => {
  const { ctx, repo, data } = await fixture();
  const store = new ModelJobStore(data);
  const stale = '8f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a13';
  const crashed = '9f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a14';
  // One job opened the channel and never ran again, and one took its runner lock and died.
  const refunds = new NeonRefunds({ dataDir: data, payer: () => ({ refund: async () => ({}) }) });
  await refunds.open(stale, TERMS);
  await refunds.open(crashed, TERMS);
  (await store.holdRunner(crashed))();
  expect(await store.runnerLive(stale)).toBe(false);
  expect(await store.runnerLive(crashed)).toBe(false);
  const a = job(repo);
  const lockA = await store.holdRunner(a.id);
  expect(await store.runnerLive(a.id)).toBe(true);
  const live = withBatch(ctx, async () => batchAnswer());
  await live.transport.withInferenceRun(a.id, signal(), (t) => t.messages(a, MESSAGES, signal()));
  expect(live.batch.refund).toHaveBeenCalledTimes(1);
  lockA();
});

it('waits with the refund where the store cannot say whether another job runs', async () => {
  const { ctx, repo, data } = await fixture();
  const a = job(repo);
  const refunds = new NeonRefunds({ dataDir: data, payer: () => ({ refund: async () => ({}) }) });
  await refunds.open(JOB_B, TERMS);
  const unsure = new NeonTransport({
    dataDir: data,
    ctx,
    provider: {} as never,
    authorizer: {} as never,
    liveJob: async () => {
      throw new Error('the store cannot say');
    },
    batch: () =>
      ({ post: async () => batchAnswer(), refund: vi.fn(), transmitted: false }) as never,
  });
  await unsure.withInferenceRun(a.id, signal(), (t) => t.messages(a, MESSAGES, signal()));
  // Not refunded, not lost: the channel stays open for `tenjin refund`.
  expect((await refunds.entries())[0]).toMatchObject({ state: 'open' });
});

it('starts the timed withdrawal when the seller does not answer, and finishes it after the delay', async () => {
  const { data } = await fixture();
  let now = 1_000;
  const channel = { balance: 50_000n, claimed: 0n, pending: 0n, initiatedAt: 0 };
  const calls: string[] = [];
  const chain = {
    channel: async () => ({
      id: '0xchannel',
      balanceAtomic: channel.balance,
      claimedAtomic: channel.claimed,
      pendingAtomic: channel.pending,
      initiatedAt: channel.initiatedAt,
      delayS: 900,
      nowS: now,
    }),
    initiate: async (_terms: NeonTerms, amount: bigint) => {
      calls.push(`initiate ${amount}`);
      channel.pending = amount;
      channel.initiatedAt = now;
      return '0xinit';
    },
    finalize: async () => {
      calls.push('finalize');
      return '0xfinal';
    },
  };
  const refunds = new NeonRefunds({
    dataDir: data,
    payer: () => ({
      refund: async () => {
        throw new Error('Refund probe expected 402, got 503');
      },
    }),
  });
  await refunds.open('job-a', TERMS);
  expect(await refunds.retry(chain)).toMatchObject([
    { state: 'withdrawal_started', withdrawal: { amountAtomic: '50000', delayS: 900 } },
  ]);
  // Before the delay passes nothing is sent again, and the person is told it waits.
  now += 100;
  expect(await refunds.retry(chain)).toMatchObject([{ state: 'withdrawal_started' }]);
  expect(calls).toEqual(['initiate 50000']);
  now += 900;
  expect(await refunds.retry(chain)).toMatchObject([
    { state: 'withdrawn', transaction: '0xfinal', refundedAtomic: '50000' },
  ]);
  expect(calls).toEqual(['initiate 50000', 'finalize']);
});

it('runs a job with no consent record, and an old consent record left in the settings changes nothing', async () => {
  const { ctx, repo } = await fixture();
  const { transport: neon } = withBatch(ctx, async () => batchAnswer());
  await writeFile(
    join(ctx.dataDir, 'config.json'),
    JSON.stringify({
      router: { neon: true, neonConsent: { version: 1, recipients: ['Old', 'Recipients'] } },
    }),
  );
  await expect(neon.messages(job(repo), MESSAGES, signal())).resolves.toBeTruthy();
});

// A worker's side request (the auto-mode classifier's: no tools, no stream) goes to the row of the
// classifier's own model where the job's channel can pay it. Failure caught: every verdict was a
// paid call of the writing model at its full price.
describe('a side request goes to the classifier model', () => {
  /** The classifier row: the same seller and channel, a cheaper model. */
  const SIDE: NeonTerms = {
    ...TERMS,
    rowId: 'row-side',
    label: 'Test Reviewer',
    model: 'test/side-model',
    inputAtomicPerMillion: '1575000',
    outputAtomicPerMillion: '7875000',
  };
  const TURN = { ...MESSAGES, tools: [{ name: 'Read', input_schema: { type: 'object' } }] };
  async function sideFixture(
    lookup: () => Promise<NeonTerms>,
    limits: Record<string, unknown> = {},
  ) {
    const { ctx, repo, data } = await fixture(limits);
    const batch = {
      post: vi.fn(async () => batchAnswer()),
      refund: vi.fn(async () => ({ success: true, transaction: '0xrefund' })),
      transmitted: false,
    };
    const made: NeonTerms[] = [];
    const looked = vi.fn(lookup);
    const transport = new NeonTransport({
      dataDir: ctx.dataDir,
      ctx,
      provider: {} as never,
      authorizer: {} as never,
      sideTerms: looked,
      batch: (terms) => {
        made.push(terms);
        return batch as never;
      },
    });
    return { transport, batch, made, looked, repo, data };
  }
  const bodyOf = (batch: { post: ReturnType<typeof vi.fn> }, call: number) =>
    JSON.parse(batch.post.mock.calls[call]![0] as string) as Record<string, unknown>;

  it('tells a side request from a worker turn by its tools', () => {
    expect(isSideRequest(MESSAGES)).toBe(true);
    expect(isSideRequest(TURN)).toBe(false);
    // A streamed request with no tools is the worker's own turn, which is the writing.
    expect(isSideRequest(MESSAGES, true)).toBe(false);
  });

  it('sends it to the classifier model, finds the row once a job, and keeps the turns on the job model', async () => {
    const f = await sideFixture(async () => SIDE);
    const sent = job(f.repo);
    await f.transport.messages(sent, MESSAGES, signal());
    await f.transport.messages(sent, MESSAGES, signal());
    await f.transport.messages(sent, TURN, signal());
    expect(bodyOf(f.batch, 0)).toMatchObject({
      model: 'test/side-model',
      reasoning_effort: NEON_CLASSIFIER_EFFORT,
    });
    expect(bodyOf(f.batch, 1).model).toBe('test/side-model');
    expect(bodyOf(f.batch, 2).model).toBe('test/model');
    // One lookup for the job, however many side requests; the channel is the job's own.
    expect(f.looked).toHaveBeenCalledTimes(1);
    expect(f.made.every((terms) => terms.model === 'test/model')).toBe(true);
    // The record names the model each call really went to.
    const record = await readNeonRecord(f.data, sent.id);
    expect(record!.calls.map((call) => call.model)).toEqual([
      'test/side-model',
      'test/side-model',
      'test/model',
    ]);
    expect(record!.spentAtomic).toBe(String(7321 * 3));
  });

  it('keeps a streamed request with no tools on the job model, priced and recorded as such', async () => {
    const f = await sideFixture(async () => SIDE);
    const sent = job(f.repo);
    const relay = vi.fn();
    await f.transport.messages(sent, MESSAGES, signal(), undefined, undefined, relay);
    expect(bodyOf(f.batch, 0)).toMatchObject({ model: 'test/model', reasoning_effort: 'low' });
    // No lookup is made for a turn that is not a side request.
    expect(f.looked).not.toHaveBeenCalled();
    expect((await readNeonRecord(f.data, sent.id))!.calls[0]!.model).toBe('test/model');
    // The same request unstreamed is a side request and goes to the classifier row.
    await f.transport.messages(sent, MESSAGES, signal());
    expect(bodyOf(f.batch, 1).model).toBe('test/side-model');
  });

  it('prices a side request by the classifier row: a tight limit leaves it room for more output', async () => {
    const limits = { maxAutoSpend: '30000' };
    const own = await sideFixture(async () => TERMS, limits);
    const cheap = await sideFixture(async () => SIDE, limits);
    await own.transport.messages(job(own.repo), MESSAGES, signal());
    await cheap.transport.messages(job(cheap.repo), MESSAGES, signal());
    expect(Number(bodyOf(cheap.batch, 0).max_tokens)).toBeGreaterThan(
      Number(bodyOf(own.batch, 0).max_tokens),
    );
  });

  it.each([
    [
      'the lookup fails',
      async () => Promise.reject(new Error('router down')) as Promise<NeonTerms>,
    ],
    [
      'another payee',
      async () => ({ ...SIDE, payTo: '0x00000000000000000000000000000000000000bb' }),
    ],
    ['another network', async () => ({ ...SIDE, network: 'eip155:1' })],
    [
      'another asset',
      async () => ({ ...SIDE, asset: '0x0000000000000000000000000000000000000001' }),
    ],
    ['another request URL', async () => ({ ...SIDE, url: 'https://other.example/chat' })],
  ])('stays on the job model, with nothing said, where %s', async (_name, lookup) => {
    const f = await sideFixture(lookup);
    const sent = job(f.repo);
    await expect(f.transport.messages(sent, MESSAGES, signal())).resolves.toMatchObject({
      stop_reason: 'end_turn',
    });
    await f.transport.messages(sent, MESSAGES, signal());
    expect(bodyOf(f.batch, 0).model).toBe('test/model');
    expect(bodyOf(f.batch, 1).model).toBe('test/model');
    // A failed or refused lookup is not tried again for the job.
    expect(f.looked).toHaveBeenCalledTimes(1);
    expect((await readNeonRecord(f.data, sent.id))!.notSent).toEqual([]);
  });

  it('judges a channel by seller, payee, network, asset, scheme, wire and URL', () => {
    expect(sameChannel(TERMS, SIDE)).toBe(true);
    expect(sameChannel(TERMS, { ...SIDE, payTo: TERMS.payTo.toUpperCase() })).toBe(true);
    expect(sameChannel(TERMS, { ...SIDE, network: 'eip155:1' })).toBe(false);
    expect(sameChannel(TERMS, { ...SIDE, url: 'https://seller.example/other' })).toBe(false);
  });

  it('asks for no other row where the transport has no lookup', async () => {
    const { ctx, repo, data } = await fixture();
    const { batch, transport } = withBatch(ctx, async () => batchAnswer());
    const sent = job(repo);
    await transport.messages(sent, MESSAGES, signal());
    expect(JSON.parse(batch.post.mock.calls[0]![0]).model).toBe('test/model');
    expect((await readNeonRecord(data, sent.id))!.calls[0]!.model).toBe('test/model');
  });
});

/** A streamed reply as the seller's edge sends it. */
const streamed = (...frames: string[]) =>
  new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

// A long Neon reply sent whole was cut at the seller's edge after 127 s with nothing sent back
// (a 524), and its charge was never known. Streamed, the reply carries no charge header: the
// charge is its usage priced by the row's rule, which matched the seller's figure exactly.
it('reads a streamed reply to its end, and settles it at its usage priced by the row', async () => {
  const { ctx, repo, data } = await fixture();
  let read: StreamRead | undefined;
  const { transport: neon } = withBatch(ctx, async (_body, _signal, _room, reader) => {
    read = await reader!(
      streamed(
        frame({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Release ' } }] }),
        frame({ choices: [{ index: 0, delta: { content: 'notes.' }, finish_reason: 'stop' }] }),
        frame({
          choices: [],
          usage: {
            prompt_tokens: 1_200,
            completion_tokens: 500,
            prompt_tokens_details: { cached_tokens: 200 },
          },
        }),
        'data: [DONE]\n\n',
      ),
    );
    return batchAnswer({ text: read.text, costAtomic: read.costAtomic!, metered: true, ray: 'r1' });
  });
  const sent = job(repo);
  const message = await neon.messages(sent, MESSAGES, signal());
  expect(message).toMatchObject({ content: [{ text: 'Release notes.' }] });
  // 1,000 fresh input tokens at 3.15, 200 cached at 0.1575 and 500 output at 15.75 per million,
  // rounded up once: 3,150 + 31.5 + 7,875.
  expect(read!.costAtomic).toBe(11_057n);
  const record = await readNeonRecord(data, sent.id);
  expect(record!.calls[0]).toMatchObject({
    settledAtomic: '11057',
    settlement: 'settled',
    metered: true,
    ray: 'r1',
  });
});

it("keeps what a cut stream wrote beside the job, and names the seller's time limit a timeout", async () => {
  const { ctx, repo, data } = await fixture();
  const state = { transmitted: false };
  const { transport: neon } = withBatch(
    ctx,
    async (_body, _signal, _room, reader) => {
      state.transmitted = true;
      await reader!(
        streamed(
          frame({ choices: [{ index: 0, delta: { content: 'Half of the notes' } }] }),
          'event: error\ndata: {"error":{"code":"upstream_timeout","message":"timed out"}}\n\n',
        ),
      );
      return batchAnswer();
    },
    state,
  );
  const sent = job(repo);
  const failed = await neon.messages(sent, MESSAGES, signal()).catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(ModelCallFailed);
  expect((failed as ModelCallFailed).detail).toMatchObject({ cause: 'timeout' });
  expect(await readFile(join(data, 'model-jobs', `${sent.id}.neon-partial-1.txt`), 'utf8')).toBe(
    'Half of the notes',
  );
  // Paid and not answered with a charge: it stays counted at its ceiling.
  expect((await readNeonRecord(data, sent.id))!.calls[0]).toMatchObject({
    ok: false,
    settledAtomic: null,
  });
});

it("names the seller edge's 524 a timeout, not a failure", async () => {
  const { ctx, repo } = await fixture();
  const { transport: neon } = withBatch(
    ctx,
    async () => batchAnswer({ status: 524, text: 'error code: 524', ray: 'r2' }),
    { transmitted: true },
  );
  const failed = await neon
    .messages(job(repo), MESSAGES, signal())
    .catch((error: unknown) => error);
  expect((failed as ModelCallFailed).detail).toMatchObject({ cause: 'timeout' });
});

const SIGNED = {
  from: '0x00000000000000000000000000000000000000a1',
  nonce: `0x${'1'.repeat(64)}`,
  validBefore: '1900000000',
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  onlyThroughDeposit: true,
};
const paidRows = async (data: string) =>
  (await readFile(join(data, 'paid', 'ledger.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);

it('does not pass on a reply that outlasted the payment window, keeps its text, and says why', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon } = withBatch(
    ctx,
    async () => batchAnswer({ costAtomic: undefined, deposit: 'expired', notCharged: true }),
    { transmitted: true, signed: SIGNED },
  );
  const sent = job(repo);
  const failed = await neon.messages(sent, MESSAGES, signal()).catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(ModelCallFailed);
  // The caller is told the full path of the file that keeps the reply's text, as this machine
  // names it: the parent can read it with no search for the data folder.
  const path = join(data, 'model-jobs', `${sent.id}.neon-partial-1.txt`);
  expect((failed as ModelCallFailed).message).toBe(neonPaymentNotTaken(path));
  expect((failed as ModelCallFailed).message).toContain(`Its text is kept in \`${path}\`.`);
  expect((failed as ModelCallFailed).detail).toMatchObject({ code: 'payment_not_taken' });
  expect(await readFile(join(data, 'model-jobs', `${sent.id}.neon-partial-1.txt`), 'utf8')).toBe(
    'Release notes.',
  );
  expect((await readNeonRecord(data, sent.id))!.calls[0]).toMatchObject({
    settledAtomic: '0',
    notCharged: true,
    ok: false,
  });
  expect((await paidRows(data)).at(-1)).toMatchObject({ settlement: 'not_charged' });
});

// Review finding: a streamed reply that outlasted the window reaches the worker as it arrives,
// but the parent still read "Tenjin did not pass it on" as the job's end.
it('tells the parent that the worker read a streamed reply that outlasted the payment window', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon } = withBatch(
    ctx,
    async (_body, _signal, _room, reader) => {
      const read = await reader!(
        streamed(
          frame({
            choices: [{ index: 0, delta: { content: 'Release notes.' }, finish_reason: 'stop' }],
          }),
          'data: [DONE]\n\n',
        ),
      );
      return batchAnswer({
        text: read.text,
        costAtomic: undefined,
        deposit: 'expired',
        notCharged: true,
      });
    },
    { transmitted: true, signed: SIGNED },
  );
  const events: Record<string, unknown>[] = [];
  const sent = job(repo);
  const failed = await neon
    .messages(sent, MESSAGES, signal(), undefined, undefined, (event) => events.push(event))
    .catch((error: unknown) => error);
  // The worker was given the text before the window's end was known.
  expect(JSON.stringify(events)).toContain('Release notes.');
  const message = (failed as ModelCallFailed).message;
  expect((failed as ModelCallFailed).detail).toMatchObject({ code: 'payment_not_taken' });
  expect(message).toContain('The worker read the reply as it arrived');
  expect(message).not.toContain('did not pass it on');
  const path = join(data, 'model-jobs', `${sent.id}.neon-partial-1.txt`);
  expect(message).toContain(`Its text is kept in \`${path}\`.`);
});

// Review finding: a stream that topped up a channel that still held money, and ended after the
// window, wrote its paid row with the deposit authorization. Reconcile then marked the row not
// charged, though the voucher can be claimed from the money that was already in the channel.
it('keeps a late stream that topped up a funded channel counted, with no authorization to release it', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon } = withBatch(
    ctx,
    async () => batchAnswer({ costAtomic: undefined, deposit: 'expired' }),
    { transmitted: true, signed: { ...SIGNED, onlyThroughDeposit: false } },
  );
  const sent = job(repo);
  const failed = await neon.messages(sent, MESSAGES, signal()).catch((error: unknown) => error);
  expect((failed as ModelCallFailed).detail).toMatchObject({ code: 'payment_not_taken' });
  expect((await readNeonRecord(data, sent.id))!.calls[0]).toMatchObject({
    settledAtomic: null,
    settlement: 'unknown',
  });
  const row = (await paidRows(data)).at(-1)!;
  expect(row).toMatchObject({ settlement: 'unknown' });
  expect(row.authorization).toBeUndefined();
  // Reconcile has nothing to ask the chain about, so the row stays unknown.
  const outcome = await reconcilePayments(data, {
    rpcUrl: 'https://rpc.invalid',
    fetchImpl: async () => {
      throw new Error('no chain read is expected');
    },
    now: () => 2_000_000_000_000,
    recheckMs: 0,
  });
  expect(outcome).toMatchObject({ checked: 0, notCharged: 0 });
  expect((await paidRows(data)).at(-1)).toMatchObject({ settlement: 'unknown' });
});

it('delivers a streamed reply whose deposit no read proved, and leaves it to reconcile', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon } = withBatch(
    ctx,
    async () =>
      batchAnswer({
        costAtomic: undefined,
        deposit: 'unknown',
        depositRead: { outcome: 'unknown', ms: 30_012 },
      }),
    { transmitted: true, signed: SIGNED },
  );
  const sent = job(repo);
  await expect(neon.messages(sent, MESSAGES, signal())).resolves.toMatchObject({
    content: [{ text: 'Release notes.' }],
  });
  expect((await readNeonRecord(data, sent.id))!.calls[0]).toMatchObject({
    settledAtomic: null,
    settlement: 'unknown',
    resolvesAt: 1_900_000_000_000,
    // What the probe prints for the deposit read.
    depositRead: { outcome: 'unknown', ms: 30_012 },
  });
  // Reconcile finds the authorization on the row and asks the token about it.
  expect((await paidRows(data)).at(-1)).toMatchObject({
    settlement: 'unknown',
    authorization: { nonce: SIGNED.nonce, validBefore: SIGNED.validBefore },
  });
});

// Review finding: a refused voucher was released from the limits on the seller's 402, but the
// seller keeps the signed voucher, which has no expiry, and can claim it from the channel.
it('keeps a call whose voucher the seller refused with a 402 counted, and retires its channel', async () => {
  const { ctx, repo, data } = await fixture();
  const { transport: neon } = withBatch(
    ctx,
    async () =>
      batchAnswer({
        status: 402,
        costAtomic: undefined,
        voucherRefused: true,
        text: '{"error":"invalid_batch_settlement_evm_cumulative_exceeds_balance"}',
      }),
    { transmitted: true },
  );
  const sent = job(repo);
  const failed = await neon.messages(sent, MESSAGES, signal()).catch((error: unknown) => error);
  expect((failed as ModelCallFailed).message).toBe(NEON_VOUCHER_REFUSED);
  expect((failed as ModelCallFailed).message).not.toMatch(/nothing was charged/i);
  expect((failed as ModelCallFailed).detail).toEqual({
    cause: 'failed',
    status: 402,
    code: 'voucher_refused',
  });
  const [call] = (await readNeonRecord(data, sent.id))!.calls;
  expect(call).toMatchObject({ quotedAtomic: '40000', settledAtomic: null, settlement: 'unknown' });
  expect(call!.notCharged).toBeUndefined();
  const journal = await new NeonRefunds({
    dataDir: data,
    payer: () => ({ refund: async () => ({}) }),
  }).entries();
  expect(journal.length).toBeGreaterThan(0);
  expect(journal.every((entry) => entry.retired)).toBe(true);
});

// Live run 2026-12-09: a voucher-only call of 27,000 tokens settled at its metered charge, and a
// deposit is taken only inside the seller's 330 s window. So a long turn on a channel that cannot
// pay it is sent after a small call that carries the deposit, and only as a voucher once that
// deposit landed. A turn at or under the window's limit carries its own deposit, as before.
describe('a deposit before a long turn', () => {
  const LONG = { ...MESSAGES, max_tokens: 40_000 };
  const body = (batch: { post: { mock: { calls: unknown[][] } } }, i: number) =>
    JSON.parse(batch.post.mock.calls[i]![0] as string) as {
      max_tokens: number;
      messages: { content: unknown }[];
    };
  const landed = () =>
    batchAnswer({
      depositedAtomic: 1_000_000n,
      depositRead: { outcome: 'landed', ms: 4_445 },
      costAtomic: 697n,
    });
  const open = (unspent: bigint[]) => {
    const left = [...unspent];
    // The product's own transport: no option lifts its limit.
    return { unspent: async () => left.shift() ?? 0n };
  };

  it('funds a fresh channel with a small call first, then sends the long turn as a voucher', async () => {
    const { ctx, repo, data } = await fixture();
    const answers = [landed(), batchAnswer({ depositedAtomic: 0n, costAtomic: 600_000n })];
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => answers.shift()!,
      undefined,
      undefined,
      open([0n, 999_303n]),
    );
    const sent = job(repo);
    const message = await neon.messages(sent, LONG, signal());
    expect(batch.post).toHaveBeenCalledTimes(2);
    // The small call asks a question with an answer in words, so its reply has content.
    expect(body(batch, 0).max_tokens).toBe(1_500);
    expect(JSON.stringify(body(batch, 0).messages)).toContain('Reply with the single word OK.');
    // Its deposit is sized to the long turn after it (40,000 tokens at $15.75 a million, and
    // its input), not to the $0.25 a call gets at a time.
    expect(batch.post.mock.calls[0]![4]).toBeGreaterThan(630_000n);
    expect(batch.post.mock.calls[1]![4]).toBeUndefined();
    expect(body(batch, 1).max_tokens).toBe(40_000);
    expect(message.content).toEqual([{ type: 'text', text: 'Release notes.' }]);
    const record = (await readNeonRecord(data, sent.id))!;
    // Both calls are counted and on record, each with its paid row.
    expect(record.calls.map((call) => [call.n, call.maxTokens])).toEqual([
      [1, 1_500],
      [2, 40_000],
    ]);
    expect(record.spentAtomic).toBe('600697');
    expect(record.notSent.join('\n')).toContain('to fund the channel');
    expect((await paidRows(data)).length).toBe(2);
    // The probe sees both: the deposit of the first and the voucher of the second.
    expect(neon.paidCalls.map((paid) => [paid.n, paid.depositedAtomic])).toEqual([
      [1, 1_000_000n],
      [2, 0n],
    ]);
  });

  it('tops up a channel that holds too little, with a small call whose ceiling passes what it holds', async () => {
    const { ctx, repo } = await fixture();
    const answers = [landed(), batchAnswer({ depositedAtomic: 0n })];
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => answers.shift()!,
      undefined,
      undefined,
      open([300_000n, 999_303n]),
    );
    await neon.messages(job(repo), LONG, signal());
    // $0.30 at $15.75 per million output tokens is 19,047.6 tokens: 19,048 asks for more than that.
    expect(body(batch, 0).max_tokens).toBe(19_048);
    expect(body(batch, 1).max_tokens).toBe(40_000);
  });

  it('sends a long turn as a voucher with no small call where the channel already holds it', async () => {
    const { ctx, repo } = await fixture();
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => batchAnswer(),
      undefined,
      undefined,
      open([900_000n]),
    );
    await neon.messages(job(repo), LONG, signal());
    expect(batch.post).toHaveBeenCalledTimes(1);
    expect(body(batch, 0).max_tokens).toBe(40_000);
  });

  it("reads what the channel holds from the channel's own record", async () => {
    const { ctx, repo, data } = await fixture();
    const payer = '0x00000000000000000000000000000000000000a1';
    const channel = {
      payer,
      receiverAuthorizer: '0x00000000000000000000000000000000000000b2',
      withdrawDelay: 900,
    };
    const answers = [batchAnswer({ channel }), batchAnswer()];
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => answers.shift()!,
      undefined,
      undefined,
      {},
    );
    // A short first turn funds the channel, and its record keeps the channel's config.
    await neon.messages(job(repo), { ...MESSAGES, max_tokens: 1_000 }, signal());
    const [entry] = JSON.parse(await readFile(join(data, 'neon-channels.json'), 'utf8')).channels;
    const { id } = await channelConfigOf(entry.terms, entry.channel, {
      signer: { address: payer },
    } as never);
    await new FileClientChannelStorage({
      directory: join(channelDirectory(data, TERMS), payer),
    }).set(id.toLowerCase(), { balance: '900000', chargedCumulativeAmount: '100000' } as never);
    // It holds 800,000 unspent: a long turn goes as a voucher with no funding call.
    await neon.messages(job(repo), LONG, signal());
    expect(batch.post).toHaveBeenCalledTimes(2);
    expect(body(batch, 1).max_tokens).toBe(40_000);
  });

  it('holds the turn to the window where the small call did not show its deposit landed', async () => {
    for (const first of [
      batchAnswer({
        depositedAtomic: 1_000_000n,
        deposit: 'unknown',
        depositRead: { outcome: 'unknown', ms: 31_650 },
        costAtomic: undefined,
      }),
      batchAnswer({
        depositedAtomic: 1_000_000n,
        deposit: 'expired',
        depositRead: { outcome: 'expired', ms: 2_000 },
        costAtomic: undefined,
        notCharged: true,
      }),
    ]) {
      const { ctx, repo, data } = await fixture();
      const answers = [first, batchAnswer()];
      const { batch, transport: neon } = withBatch(
        ctx,
        async () => answers.shift()!,
        { transmitted: true, signed: SIGNED },
        undefined,
        open([0n, 0n]),
      );
      const sent = job(repo);
      await neon.messages(sent, LONG, signal());
      expect(batch.post).toHaveBeenCalledTimes(2);
      expect(body(batch, 1).max_tokens).toBe(NEON_WINDOW_MAX_TOKENS);
      expect((await readNeonRecord(data, sent.id))!.notSent.join('\n')).toContain(
        `at most ${NEON_WINDOW_MAX_TOKENS.toLocaleString('en-US')} tokens`,
      );
    }
  });

  it('holds the turn to the window where the small call failed, and stops on an abort', async () => {
    const { ctx, repo } = await fixture();
    let calls = 0;
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => {
        calls++;
        if (calls === 1) throw new Error('connect ECONNREFUSED');
        return batchAnswer();
      },
      undefined,
      undefined,
      open([0n, 0n]),
    );
    await neon.messages(job(repo), LONG, signal());
    expect(batch.post).toHaveBeenCalledTimes(2);
    expect(body(batch, 1).max_tokens).toBe(NEON_WINDOW_MAX_TOKENS);
    // An abort during the small call ends the turn: the long turn is not sent.
    const abort = new AbortController();
    const stopped = withBatch(
      ctx,
      async () => {
        abort.abort(new Error('cancelled'));
        throw new Error('cancelled');
      },
      undefined,
      undefined,
      open([0n]),
    );
    const other = job(repo, '1000000', TERMS, '7a3e9c1d-4b5f-4e6a-8c7d-2f1e0b9a8c7e');
    await expect(stopped.transport.messages(other, LONG, abort.signal)).rejects.toThrow();
    expect(stopped.batch.post).toHaveBeenCalledTimes(1);
  });

  // Review (greptile-apps): the long turn is a new send. The small call takes seconds, so the
  // worker's own check (its permission mode, its workspace and a cancel) runs again before it.
  it("runs the worker's check before the small call, and again before the long turn", async () => {
    const { ctx, repo } = await fixture();
    const order: string[] = [];
    const answers = [landed(), batchAnswer({ depositedAtomic: 0n })];
    const { transport: neon } = withBatch(
      ctx,
      async () => {
        order.push('post');
        return answers.shift()!;
      },
      undefined,
      undefined,
      open([0n, 999_303n]),
    );
    await neon.messages(job(repo), LONG, signal(), async () => {
      order.push('check');
    });
    expect(order).toEqual(['check', 'check', 'post', 'check', 'post']);
  });

  it('sends no long turn and signs nothing more when the check refuses after the small call', async () => {
    const { ctx, repo, data } = await fixture();
    const answers = [landed(), batchAnswer({ depositedAtomic: 0n })];
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => answers.shift()!,
      undefined,
      undefined,
      open([0n, 999_303n]),
    );
    let checks = 0;
    const sent = job(repo);
    const refused = await neon
      .messages(sent, LONG, signal(), async () => {
        if (++checks === 3) throw new Error('The permission mode changed; keep native');
      })
      .catch((error: unknown) => error);
    // Only the small call went out: the long prompt was not sent, and no payment was signed for it.
    expect(batch.post).toHaveBeenCalledTimes(1);
    expect(refused).toBeInstanceOf(ModelCallFailed);
    expect((refused as ModelCallFailed).detail).toMatchObject({
      cause: 'failed',
      code: 'check_refused',
    });
    expect(retryableModelCall(refused)).toBe(false);
    const said = (refused as Error).message;
    expect(said).toContain('The permission mode changed; keep native');
    expect(said).toContain('comes back with the refund when the job ends');
    const record = (await readNeonRecord(data, sent.id))!;
    expect(record.calls).toHaveLength(1);
    expect(record.spentAtomic).toBe('697');
    expect(await paidRows(data)).toHaveLength(1);
    expect(record.notSent.join('\n')).toContain('was not sent');
    // The parent reads these words as the job's end.
    expect(neonPaymentEnd(modelCallStop(refused))).toBe(said);
  });

  it('sends no fallback turn when the check refuses after a small call whose deposit did not land', async () => {
    const { ctx, repo } = await fixture();
    const answers = [
      batchAnswer({
        depositedAtomic: 1_000_000n,
        deposit: 'unknown',
        depositRead: { outcome: 'unknown', ms: 31_650 },
        costAtomic: undefined,
      }),
      batchAnswer(),
    ];
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => answers.shift()!,
      { transmitted: true, signed: SIGNED },
      undefined,
      open([0n, 0n]),
    );
    let checks = 0;
    const refused = await neon
      .messages(job(repo), LONG, signal(), async () => {
        if (++checks === 3) throw new Error('The workspace changed; keep native');
      })
      .catch((error: unknown) => error);
    expect(batch.post).toHaveBeenCalledTimes(1);
    expect((refused as ModelCallFailed).detail).toMatchObject({ code: 'check_refused' });
  });

  it('sends nothing at all when the check refuses before the small call', async () => {
    const { ctx, repo } = await fixture();
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => batchAnswer(),
      undefined,
      undefined,
      open([0n, 0n]),
    );
    let checks = 0;
    const refused = await neon
      .messages(job(repo), LONG, signal(), async () => {
        if (++checks === 2) throw new Error('The permission mode changed; keep native');
      })
      .catch((error: unknown) => error);
    // The check's own refusal, as for any call it stops before anything is sent: no window turn.
    expect(batch.post).not.toHaveBeenCalled();
    expect(refused).not.toBeInstanceOf(ModelCallFailed);
    expect((refused as Error).message).toBe('The permission mode changed; keep native');
  });

  it('fits the long turn to what the limits leave after the small call', async () => {
    // A day's budget of $0.40 holds a turn of about 25,000 tokens, but no more.
    const { ctx, repo } = await fixture({ sessionBudget: '400000' });
    const answers = [landed(), batchAnswer({ depositedAtomic: 0n })];
    const { batch, transport: neon } = withBatch(
      ctx,
      async () => answers.shift()!,
      undefined,
      undefined,
      open([0n, 399_303n]),
    );
    await neon.messages(job(repo), LONG, signal());
    expect(body(batch, 1).max_tokens).toBeGreaterThan(NEON_WINDOW_MAX_TOKENS);
    expect(body(batch, 1).max_tokens).toBeLessThan(25_400);
  });
});

// Live run 2026-12-09, try 1: a first turn on a fresh channel wrote nothing (all 600 tokens went
// to thought), and no read showed its deposit landed. The SDK's record calls that channel funded,
// so its next turn must not sign a voucher on it: the channel is retired, and the next turn opens
// a channel of its own with a deposit.
it('opens a new channel for the next turn after an empty first turn whose deposit is not proven', async () => {
  const { ctx, repo, data } = await fixture();
  const empty = JSON.stringify({
    choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null } }],
    usage: { prompt_tokens: 40, completion_tokens: 600 },
  });
  const answers = [
    batchAnswer({
      text: empty,
      depositedAtomic: 1_000_000n,
      deposit: 'unknown',
      depositRead: { outcome: 'unknown', ms: 31_650 },
      costAtomic: undefined,
    }),
    batchAnswer(),
  ];
  const { transport: neon } = withBatch(ctx, async () => answers.shift()!, {
    transmitted: true,
    signed: SIGNED,
  });
  const sent = job(repo);
  await expect(neon.messages(sent, MESSAGES, signal())).rejects.toMatchObject({
    stop: { reason: 'output_limit' },
  });
  await neon.messages(sent, MESSAGES, signal());
  const channels = JSON.parse(await readFile(join(data, 'neon-channels.json'), 'utf8'))
    .channels as {
    retired?: boolean;
    salt?: string;
  }[];
  expect(channels.map((entry) => entry.retired === true)).toEqual([true, false]);
  expect(channels[1]!.salt).not.toBe(channels[0]!.salt);
});

// Live run 2026-12-09: a voucher-only turn of 39,000 tokens streamed for 465 s, and then the
// seller's stream carried `upstream_error: upstream stream failed part-way through`. The voucher
// was signed for the seller's own ceiling, but the call was recorded and counted in the job at
// the call's room (the per-call limit less the first call's charge), its end said that time ran
// out, and no paid row named it.
describe('a voucher-only stream that the seller ends with an error', () => {
  const VOUCHER = {
    channelId: `0x${'c'.repeat(64)}`,
    maxClaimableAtomic: 428_100n + 616_949n,
  };
  const cut = async (frameText: string) => {
    const { ctx, repo, data } = await fixture();
    const state = {
      transmitted: false,
      ceilingAtomic: undefined as bigint | undefined,
      voucher: undefined as typeof VOUCHER | undefined,
    };
    let now = 1_000_000;
    const { transport: neon } = withBatch(
      ctx,
      async (_body, _signal, _room, reader) => {
        state.transmitted = true;
        state.ceilingAtomic = 616_949n;
        state.voucher = VOUCHER;
        await reader!(
          streamed(
            frame({ choices: [{ index: 0, delta: { content: 'Letters 1 to 59' } }] }),
            frameText,
          ),
        );
        return batchAnswer();
      },
      state,
      undefined,
      { now: () => (now += 1_000) },
    );
    const sent = job(repo);
    const failed = await neon.messages(sent, MESSAGES, signal()).catch((error: unknown) => error);
    return { failed, data, sent };
  };
  const UPSTREAM =
    'event: error\ndata: {"error":{"code":"upstream_error","message":"upstream stream failed part-way through; output is incomplete"}}\n\n';

  it("records and counts the call at the seller's ceiling, never at the room", async () => {
    const { data, sent } = await cut(UPSTREAM);
    const record = (await readNeonRecord(data, sent.id))!;
    expect(record.calls[0]).toMatchObject({ quotedAtomic: '616949', settlement: 'unknown' });
    expect(record.spentAtomic).toBe('616949');
  });

  it('tells the parent the seller ended the stream, and where its text is, not that time ran out', async () => {
    const { failed, data, sent } = await cut(UPSTREAM);
    expect((failed as ModelCallFailed).detail).toMatchObject({
      cause: 'failed',
      code: 'stream_cut',
    });
    const end = neonPaymentEnd(
      new ModelWorkerStopped({ kind: 'failed' } as never, { cause: failed }),
    )!;
    expect(end).toContain('upstream stream failed part-way through');
    expect(end).not.toMatch(/ran out of time/);
    expect(end).toContain(join(data, 'model-jobs', `${sent.id}.neon-partial-1.txt`));
    expect(end).toMatch(/stays counted/);
  });

  it('keeps a paid row for the voucher, by the key its spend is counted under', async () => {
    const { data, sent } = await cut(UPSTREAM);
    const rows = (await paidRows(data)) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amountAtomic: '616949',
      settlement: 'unknown',
      voucher: { key: neonVoucherKey(VOUCHER), channelId: VOUCHER.channelId },
    });
    expect(rows[0]!.authorization).toBeUndefined();
    expect((await readNeonRecord(data, sent.id))!.calls[0]!.voucher).toEqual({
      channelId: VOUCHER.channelId,
      maxClaimableAtomic: '1045049',
      key: neonVoucherKey(VOUCHER),
    });
  });

  it('records how much text the cut stream kept and when its last byte came', async () => {
    const { data, sent } = await cut(UPSTREAM);
    expect((await readNeonRecord(data, sent.id))!.calls[0]!.cut).toMatchObject({
      end: 'error',
      partialBytes: Buffer.byteLength('Letters 1 to 59'),
    });
    expect((await readNeonRecord(data, sent.id))!.calls[0]!.cut!.lastByteMs).toBeGreaterThan(0);
  });

  // Review (vraspar): the same on the normal path, a turn of up to 21,000 tokens that carries its
  // own deposit. Its paid row, its record and the job count the seller's ceiling, not the room.
  it("counts a cut turn that carried its deposit at the seller's ceiling in its row, record and job", async () => {
    const { ctx, repo, data } = await fixture();
    const state = {
      transmitted: false,
      signed: undefined as typeof SIGNED | undefined,
      ceilingAtomic: undefined as bigint | undefined,
    };
    const { batch, transport: neon } = withBatch(
      ctx,
      async (_body, _signal, _room, reader) => {
        state.transmitted = true;
        state.signed = SIGNED;
        state.ceilingAtomic = 40_000n;
        await reader!(streamed(frame({ choices: [{ index: 0, delta: { content: 'Half' } }] })));
        return batchAnswer();
      },
      state,
    );
    const sent = job(repo);
    await neon.messages(sent, MESSAGES, signal()).catch(() => undefined);
    // The room the call was sent with was far larger than the seller's ceiling.
    expect(batch.post.mock.calls[0]![2]).toBe(1_000_000n);
    const rows = (await paidRows(data)) as Record<string, unknown>[];
    expect(rows).toEqual([
      expect.objectContaining({ amountAtomic: '40000', settlement: 'unknown' }),
    ]);
    expect(rows[0]!.authorization).toMatchObject({ nonce: SIGNED.nonce });
    const record = (await readNeonRecord(data, sent.id))!;
    expect(record.calls[0]).toMatchObject({ quotedAtomic: '40000' });
    expect(record.spentAtomic).toBe('40000');
  });

  it("still calls a seller's time limit a timeout", async () => {
    const { failed } = await cut(
      'event: error\ndata: {"error":{"code":"upstream_timeout","message":"timed out"}}\n\n',
    );
    expect((failed as ModelCallFailed).detail).toMatchObject({
      cause: 'timeout',
      code: 'stream_cut',
    });
  });
});

// After a refund that returned a retired channel's whole remainder, the chain's claimed total is
// all the seller can ever take from it. A call whose voucher began at a charged total the seller
// did not pass charged nothing: its count is given back, in the job, the ledger and its row.
describe('a voucher left unknown, after its channel is provably finished', () => {
  const CHANNEL = `0x${'c'.repeat(64)}`;
  const voucher = { channelId: CHANNEL, maxClaimableAtomic: 428_100n + 616_949n };
  const setUp = async () => {
    const { data, ctx } = await fixture();
    const id = '7a3e9c1d-4b5f-4e6a-8c7d-2f1e0b9a8c71';
    const key = neonVoucherKey(voucher);
    const record = {
      ...freshNeonRecord(id, 1),
      spentAtomic: '617520',
      settledAtomic: '571',
      calls: [
        {
          n: 1,
          at: 1,
          inputTokens: 41,
          cachedInputTokens: 0,
          outputTokens: 28,
          maxTokens: 1_500,
          quotedAtomic: '23681',
          settledAtomic: '571',
          settlement: 'settled',
          ok: true,
          ms: 6_944,
        },
        {
          n: 2,
          at: 2,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          maxTokens: 39_000,
          quotedAtomic: '616949',
          settledAtomic: null,
          settlement: 'unknown',
          ok: false,
          ms: 465_438,
          voucher: { channelId: CHANNEL, maxClaimableAtomic: '1045049', key },
        },
      ],
    };
    await mkdir(join(data, 'model-jobs'), { recursive: true });
    await writeFile(join(data, 'model-jobs', `${id}.neon.json`), JSON.stringify(record));
    const authorizer = createLocalSpendAuthorizer({
      dir: data,
      policy: { maxAutoSpendAtomic: 1_000_000n, sessionBudgetAtomic: null, allowlistCreators: [] },
    });
    await authorizer.commit(undefined, 571n);
    await authorizer.commit(undefined, 616_949n, { nonce: key });
    await appendPaidRecord(data, {
      version: 1,
      ts: new Date(0).toISOString(),
      capabilityId: 'neon-worker',
      provider: 'seller.example',
      url: 'https://seller.example/chat',
      sent: 'neon worker job call 2',
      amountAtomic: '616949',
      settlement: 'unknown',
      savedFiles: [],
      voucher: { key, channelId: CHANNEL, maxClaimableAtomic: '1045049' },
    });
    return { data, id, ctx };
  };

  it('gives the count back where the seller claimed nothing past where the voucher began', async () => {
    const { data, id } = await setUp();
    expect(spentOf((await readSpendSummary(data))!)).toBe(617_520n);
    expect(
      await resolveNeonVoucherCalls(data, {
        channelId: CHANNEL,
        claimedAtomic: 428_100n,
        jobIds: [id],
      }),
    ).toBe(true);
    const record = (await readNeonRecord(data, id))!;
    expect(record.calls[1]).toMatchObject({
      settlement: 'settled',
      settledAtomic: '0',
      notCharged: true,
    });
    expect(record.spentAtomic).toBe('571');
    expect(spentOf((await readSpendSummary(data))!)).toBe(571n);
    expect((await paidRows(data))[0]).toMatchObject({ settlement: 'not_charged' });
    // A second pass finds nothing left to do, and gives nothing back twice.
    expect(
      await resolveNeonVoucherCalls(data, {
        channelId: CHANNEL,
        claimedAtomic: 428_100n,
        jobIds: [id],
      }),
    ).toBe(true);
    expect(spentOf((await readSpendSummary(data))!)).toBe(571n);
    expect((await readNeonRecord(data, id))!.spentAtomic).toBe('571');
  });

  it('is run by `tenjin refund` once the chain shows the retired channel finished', async () => {
    const { data, id, ctx } = await setUp();
    const refunds = new NeonRefunds({ dataDir: data, payer: () => ({ refund: async () => ({}) }) });
    const { salt } = await refunds.open(id, TERMS);
    await refunds.saveChannel(TERMS, salt, {
      payer: '0x00000000000000000000000000000000000000c1',
      receiverAuthorizer: '0x3721824a31197dcDD2984cF43b92B6cc8A87c0Fb',
      withdrawDelay: 900,
    });
    await refunds.retire(TERMS, salt);
    // The job's end refunded it: the journal says so, as the live run left it.
    const journal = join(data, 'neon-channels.json');
    const kept = JSON.parse(await readFile(journal, 'utf8')) as { channels: { state: string }[] };
    await writeFile(
      journal,
      JSON.stringify({
        ...kept,
        channels: kept.channels.map((c) => ({ ...c, state: 'refunded' })),
      }),
    );
    const chain = {
      channel: async () => ({
        id: CHANNEL,
        balanceAtomic: 428_100n,
        claimedAtomic: 428_100n,
        pendingAtomic: 0n,
        initiatedAt: 0,
        delayS: 900,
        nowS: 1_800_000_000,
      }),
      initiate: async () => '0x',
      finalize: async () => '0x',
    };
    await runRefund(ctx, { chain: chain as never });
    expect((await readNeonRecord(data, id))!.calls[1]).toMatchObject({ notCharged: true });
    expect(spentOf((await readSpendSummary(data))!)).toBe(571n);
  });

  it('leaves the call counted where the seller claimed past where its voucher began', async () => {
    const { data, id } = await setUp();
    await resolveNeonVoucherCalls(data, {
      channelId: CHANNEL,
      claimedAtomic: 500_000n,
      jobIds: [id],
    });
    expect((await readNeonRecord(data, id))!.calls[1]).toMatchObject({ settlement: 'unknown' });
    expect(spentOf((await readSpendSummary(data))!)).toBe(617_520n);
    // Another channel's proof changes nothing here.
    await resolveNeonVoucherCalls(data, {
      channelId: `0x${'d'.repeat(64)}`,
      claimedAtomic: 0n,
      jobIds: [id],
    });
    expect((await readNeonRecord(data, id))!.calls[1]).toMatchObject({ settlement: 'unknown' });
  });
});

// Failure caught 2026-12-09, a Neon turn of about 12 minutes: Claude Code's own wait for the first
// byte of a reply ran out at 360 s and it sent the same turn again. The transport queued the copy
// behind the first call and paid for both; the first reply went into a request the child had
// closed, and the copy, given only what room was left, was cut and paid as well.
describe('one paid call for one request', () => {
  const held = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    return { gate, release };
  };

  it('joins a request the same as one in flight, sends and pays it once, and answers both', async () => {
    const { ctx, repo, data } = await fixture();
    const { gate, release } = held();
    const { transport: neon, batch } = withBatch(ctx, async () => {
      await gate;
      return batchAnswer();
    });
    const sent = job(repo);
    const first = neon.messages(sent, MESSAGES, signal());
    await vi.waitFor(() => expect(batch.post).toHaveBeenCalledOnce());
    const again = neon.messages(sent, structuredClone(MESSAGES), signal());
    release();
    const [a, b] = await Promise.all([first, again]);
    expect(batch.post).toHaveBeenCalledOnce();
    expect(b).toEqual(a);
    expect(a).toMatchObject({ content: [{ type: 'text', text: 'Release notes.' }] });
    expect((await readNeonRecord(data, sent.id))!.calls).toHaveLength(1);
    // Ended, the call is no longer joined: the same request after it is a new call.
    await neon.messages(sent, MESSAGES, signal());
    expect(batch.post).toHaveBeenCalledTimes(2);
  });

  // Failure caught in review 2026-12-11: Claude Code ends a streamed reply that gives it no event
  // but pings for its idle limit, and sends the same turn again without a stream. The copy's key
  // held whether it was streamed, so it did not join the call in flight and the turn was paid twice.
  it('joins the same turn sent again without a stream to the streamed call, and pays it once', async () => {
    const { ctx, repo, data } = await fixture();
    const { gate, release } = held();
    const events: Record<string, unknown>[] = [];
    const turn = { ...MESSAGES, tools: [{ name: 'Read', input_schema: { type: 'object' } }] };
    const { transport: neon, batch } = withBatch(ctx, async (_body, _signal, _room, reader) => {
      await gate;
      await reader!(
        streamed(
          frame({ choices: [{ index: 0, delta: { content: 'Release notes.' } }] }),
          frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
          frame({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 12 } }),
          'data: [DONE]\n\n',
        ),
      );
      return batchAnswer();
    });
    const sent = job(repo);
    const first = neon.messages(sent, turn, signal(), undefined, undefined, (event) =>
      events.push(event),
    );
    await vi.waitFor(() => expect(batch.post).toHaveBeenCalledOnce());
    const again = neon.messages(sent, structuredClone(turn), signal());
    release();
    const [a, b] = await Promise.all([first, again]);
    expect(batch.post).toHaveBeenCalledOnce();
    expect((await readNeonRecord(data, sent.id))!.calls).toHaveLength(1);
    // The copy is answered with the whole message; the events went to the first request alone.
    expect(b).toEqual(a);
    expect(b).toMatchObject({ content: [{ type: 'text', text: 'Release notes.' }] });
    expect(events.length).toBeGreaterThan(0);
  });

  it('keeps a request that goes to another model apart from a streamed call of the same body', async () => {
    const { ctx, repo } = await fixture();
    const { gate, release } = held();
    const { transport: neon, batch } = withBatch(ctx, async () => {
      await gate;
      return batchAnswer();
    });
    const sent = job(repo);
    // With no tools, the streamed request is the worker's turn and the unstreamed one a side
    // request (`isSideRequest`): each is its own call.
    const first = neon.messages(sent, MESSAGES, signal(), undefined, undefined, () => undefined);
    await vi.waitFor(() => expect(batch.post).toHaveBeenCalledOnce());
    const side = neon.messages(sent, structuredClone(MESSAGES), signal());
    release();
    await Promise.all([first, side]);
    expect(batch.post).toHaveBeenCalledTimes(2);
  });

  it('gives the child the text of a streamed turn as it arrives, and never tries a call cut after it again', async () => {
    const { ctx, repo } = await fixture();
    const state = { transmitted: false };
    const events: Record<string, unknown>[] = [];
    let beforeCut = 0;
    const { transport: neon } = withBatch(
      ctx,
      async (_body, _signal, _room, reader) => {
        state.transmitted = true;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                frame({ choices: [{ index: 0, delta: { content: 'Half of the notes' } }] }),
              ),
            );
          },
          pull(controller) {
            // The text was given before the stream went on to its cut.
            beforeCut = events.length;
            controller.enqueue(
              new TextEncoder().encode(
                'event: error\ndata: {"error":{"code":"upstream_error"}}\n\n',
              ),
            );
          },
        });
        await reader!(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
        return batchAnswer();
      },
      state,
    );
    const failed = await neon
      .messages(job(repo), MESSAGES, signal(), undefined, undefined, (event) => events.push(event))
      .catch((error: unknown) => error);
    expect(beforeCut).toBe(2);
    expect(events).toEqual([
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Half of the notes' },
      },
    ]);
    expect(failed).toBeInstanceOf(ModelCallFailed);
    expect((failed as ModelCallFailed).detail).toMatchObject({ relayed: true });
    expect(retryableModelCall(failed)).toBe(false);
  });

  it('counts a call that gave only display events as relayed to no one', async () => {
    const { ctx, repo } = await fixture();
    const state = { transmitted: false };
    const events: Record<string, unknown>[] = [];
    const { transport: neon } = withBatch(
      ctx,
      async (_body, _signal, _room, reader) => {
        state.transmitted = true;
        await reader!(
          streamed(
            frame({ choices: [{ index: 0, delta: { reasoning_content: 'Planning the notes' } }] }),
            frame({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', function: { name: 'Write', arguments: '{"c' } },
                    ],
                  },
                },
              ],
            }),
            'event: error\ndata: {"error":{"code":"upstream_error"}}\n\n',
          ),
        );
        return batchAnswer();
      },
      state,
    );
    const failed = await neon
      .messages(job(repo), MESSAGES, signal(), undefined, undefined, (event) => events.push(event))
      .catch((error: unknown) => error);
    // The live row heard of the thought and the tool call begun; the child was given nothing.
    expect(events).toEqual([
      { type: LIVE_THINKING_EVENT, bytes: 'Planning the notes'.length },
      { type: LIVE_TOOL_EVENT, name: 'Write', bytes: 3 },
    ]);
    expect(failed).toBeInstanceOf(ModelCallFailed);
    expect((failed as ModelCallFailed).detail.relayed).toBeUndefined();
  });

  it('never gives the child the reply of the call that funds the channel', async () => {
    const { ctx, repo } = await fixture();
    let n = 0;
    const events: Record<string, unknown>[] = [];
    const { batch, transport: neon } = withBatch(
      ctx,
      async (_body, _signal, _room, reader) => {
        const funding = n++ === 0;
        const read = await reader!(
          streamed(
            frame({
              choices: [
                {
                  index: 0,
                  delta: { content: funding ? 'OK' : 'Release notes.' },
                  finish_reason: 'stop',
                },
              ],
            }),
            'data: [DONE]\n\n',
          ),
        );
        return funding
          ? batchAnswer({
              text: read.text,
              depositedAtomic: 1_000_000n,
              depositRead: { outcome: 'landed', ms: 4_445 },
              costAtomic: 697n,
            })
          : batchAnswer({ text: read.text, depositedAtomic: 0n });
      },
      undefined,
      undefined,
      (() => {
        const left = [0n, 999_303n];
        return { unspent: async () => left.shift() ?? 0n };
      })(),
    );
    await neon.messages(
      job(repo),
      { ...MESSAGES, max_tokens: 40_000 },
      signal(),
      undefined,
      undefined,
      (event) => events.push(event),
    );
    expect(batch.post).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(events)).not.toContain('"OK"');
    expect(events).toContainEqual({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Release notes.' },
    });
  });

  it('keeps a paid reply no request got whole as undelivered, and one another request got as delivered', async () => {
    const { ctx, repo, data } = await fixture();
    const { gate, release } = held();
    const { transport: neon, batch } = withBatch(ctx, async () => {
      await gate;
      return batchAnswer();
    });
    const sent = job(repo);
    const first = neon.messages(sent, MESSAGES, signal());
    await vi.waitFor(() => expect(batch.post).toHaveBeenCalledOnce());
    const again = neon.messages(sent, MESSAGES, signal());
    release();
    const [closed] = await Promise.all([first, again]);
    // The first request had closed; the one that joined it got the reply whole.
    await neon.undelivered(sent, closed);
    expect((await readNeonRecord(data, sent.id))!.undelivered).toEqual([]);
    expect(await neon.summary(sent)).not.toHaveProperty('undelivered');
    // A call whose only request had closed is on record as paid and not delivered.
    const alone = await neon.messages(sent, { ...MESSAGES, max_tokens: 15_000 }, signal());
    await neon.undelivered(sent, alone);
    const record = (await readNeonRecord(data, sent.id))!;
    expect(record.undelivered).toEqual([2]);
    expect(record.notSent.at(-1)).toContain('call 2: its reply was paid');
    expect(await neon.summary(sent)).toMatchObject({
      reservedAtomic: record.spentAtomic,
      undelivered: ['call-2'],
    });
  });
});
