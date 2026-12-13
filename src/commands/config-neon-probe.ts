import { randomUUID } from 'node:crypto';
import { readChannelBalanceAndTotalClaimed } from '@x402/evm/batch-settlement/client';
import { readFile } from 'node:fs/promises';
import { CliError } from '../lib/errors';
import { resolveContextSettings } from '../lib/settings';
import { resolveSpendAuthorizer, resolveWalletProvider } from '../lib/wallet';
import type { CommandContext, CommandResult } from '../context';
import { modelSettings } from '../router/model-settings';
import type { ModelJob } from '../router/model-job';
import { chainReader, latestBlockReader, type ChainRead } from '../router/routing-payer';
import { NEON_TURN_MAX_TOKENS } from '../router/neon-chat';
import { neonChannelOfJob } from '../router/neon-refund';
import { lookupNeonTerms } from '../router/neon-terms';
import { NeonTransport, readNeonRecord } from '../router/neon-transport';
import { channelConfigOf, type WithdrawDeps } from '../router/neon-withdraw';

export const NEON_PROBE_ENV = 'EVERVERB_NEON_PROBE';

/**
 * A DEV-ONLY DOOR for the Neon evaluation, hidden and off unless `EVERVERB_NEON_PROBE=1`: it reads
 * the Neon provider row, sends the given request body through the Neon transport under those
 * terms, and prints the reply, its usage and what the call was quoted and charged. It is the
 * worker's own payment code under the person's own limits, with no worker around it. The
 * channel's remainder comes back through `eververb refund`.
 *
 * A file that holds a JSON array sends each body in turn, as calls of one job on one channel: a
 * long streamed call and then a short one show whether the first was recorded on the channel as
 * the seller charged it (the second then needs no corrective 402). Each call prints its deposit
 * read (`landed`, `expired` or `unknown`, and how long the read took) and its corrective 402.
 *
 * A body's `max_tokens` is sent through the product's own path, up to the turn limit
 * ({@link NEON_TURN_MAX_TOKENS}): a long turn on a channel that cannot pay it goes after a small
 * call that funds the channel, which is printed first. The person's limits still step it down.
 * After each call it prints whether the call paid with a deposit or with a voucher only, and the
 * channel's balance and claimed total on chain, as information: the seller may claim later.
 */
export async function runNeonProbe(
  file: string | undefined,
  _flags: Record<string, never>,
  ctx: CommandContext,
): Promise<CommandResult> {
  if (process.env[NEON_PROBE_ENV] !== '1')
    throw new CliError('USAGE', `This is a dev door: set ${NEON_PROBE_ENV}=1 to use it.`);
  const settings = await resolveContextSettings(ctx);
  const provider = resolveWalletProvider(ctx);
  const transport = new NeonTransport({
    dataDir: ctx.dataDir,
    ctx,
    provider,
    authorizer: resolveSpendAuthorizer(ctx, settings.policy),
    readContract: chainReader(settings.rpcUrl),
    readLatestBlock: latestBlockReader(settings.rpcUrl),
  });
  const read = chainReader(settings.rpcUrl);
  const terms = await lookupNeonTerms({ ctx, baseUrl: settings.baseUrl });
  const abort = new AbortController();
  if (file === undefined) throw new CliError('USAGE', 'Give the request body file.');
  const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
  const bodies = (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
  const current = await modelSettings(ctx.dataDir, process.cwd(), 'neon');
  if (!current)
    throw new CliError('USAGE', 'The working directory no longer exists or cannot be read.');
  const job = {
    id: randomUUID(),
    sessionId: 'probe',
    turnId: 'probe',
    callId: 'probe',
    root: process.cwd(),
    task: 'probe',
    native: {},
    decision: { provider: 'neon', neonTerms: terms, maxOutputTokens: NEON_TURN_MAX_TOKENS },
    capAtomic: current.maxJobAtomic.toString(),
    state: 'running',
    expiresAt: Date.now() + 60_000,
  } as unknown as ModelJob;
  const results: CommandResult[] = [];
  for (const body of bodies) {
    let failure: unknown;
    let message: Record<string, unknown> | undefined;
    transport.paidCalls = [];
    try {
      message = await transport.messages(job, body, abort.signal);
    } catch (error) {
      failure = error;
    }
    const chain = await channelOnChain(ctx.dataDir, job.id, read);
    // How each call of this body paid, by its number: a call that failed after it was paid has
    // no entry, so the funding call before it is never printed as its payment.
    const last = (await readNeonRecord(ctx.dataDir, job.id))?.calls.at(-1)?.n;
    const own = transport.paidCalls.find((paid) => paid.n === last);
    const before = transport.paidCalls.find((paid) => paid.n !== last);
    results.push(
      await summary(terms.label, job.id, ctx.dataDir, message, failure, transport.lastRaw, {
        ...(own ? { paid: own } : {}),
        // A long turn on a channel that could not pay it went after a call that funded it.
        ...(before ? { funding: before } : {}),
        chain,
      }),
    );
    if (!message) break;
  }
  if (results.length === 1) return results[0]!;
  return {
    data: { calls: results.map((result) => result.data) },
    humanLines: results.flatMap((result, index) => [
      `call ${index + 1}`,
      ...(result.humanLines ?? []),
    ]),
  };
}

/** What the probe prints of a call beside its record: how it paid, and the channel on chain. */
export type ProbeExtra = {
  paid?: { depositedAtomic: bigint; signedSends: number };
  /** The call that funded the channel before the turn, where one went first. */
  funding?: { n: number; depositedAtomic: bigint; signedSends: number };
  chain?: { balanceAtomic: bigint; claimedAtomic: bigint } | 'unread';
};

/** The job's channel balance and claimed total on chain; `unread` where it cannot say. */
async function channelOnChain(
  dataDir: string,
  jobId: string,
  read: ChainRead,
): Promise<ProbeExtra['chain']> {
  try {
    const entry = await neonChannelOfJob(dataDir, jobId);
    if (!entry?.channel) return 'unread';
    // A saved config needs no seller answer: the payer it names is the wallet that paid.
    const { id } = await channelConfigOf(entry.terms, entry.channel, {
      signer: { address: entry.channel.payer },
    } as unknown as WithdrawDeps);
    const reader = {
      readContract: (args: Parameters<ChainRead>[0]) => read(args, 10_000),
    } as unknown as Parameters<typeof readChannelBalanceAndTotalClaimed>[0];
    const [balanceAtomic, claimedAtomic] = await readChannelBalanceAndTotalClaimed(reader, id);
    return { balanceAtomic, claimedAtomic };
  } catch {
    return 'unread';
  }
}

/** The seller's own notice in a reply, such as NanoGPT's reasoning-budget message. */
export function sellerNotice(raw: string): string | undefined {
  return /"([^"]*max_tokens[^"]*(?:reasoning|effort)[^"]*)"/i.exec(raw)?.[1];
}

/** The same summary for a reply and for a failure: what was asked, charged and spent on thought. */
export async function summary(
  seller: string,
  jobId: string,
  dataDir: string,
  message: Record<string, unknown> | undefined,
  failure: unknown,
  raw: string,
  extra: ProbeExtra = {},
): Promise<CommandResult> {
  const calls = (await readNeonRecord(dataDir, jobId))?.calls ?? [];
  const call = calls.at(-1);
  const funding = extra.funding
    ? { ...extra.funding, call: calls.find((entry) => entry.n === extra.funding!.n) }
    : undefined;
  const stop = message
    ? String(message.stop_reason)
    : failure instanceof Error
      ? failure.message
      : String(failure);
  const notice = sellerNotice(raw);
  return {
    data: {
      seller,
      ok: message !== undefined,
      stop,
      message,
      call,
      ...(notice ? { notice } : {}),
      ...(extra.paid
        ? {
            paid: {
              depositedAtomic: extra.paid.depositedAtomic.toString(),
              signedSends: extra.paid.signedSends,
            },
          }
        : {}),
      ...(funding
        ? {
            funding: {
              n: funding.n,
              depositedAtomic: funding.depositedAtomic.toString(),
              signedSends: funding.signedSends,
              call: funding.call,
            },
          }
        : {}),
      ...(extra.chain && extra.chain !== 'unread'
        ? {
            chain: {
              balanceAtomic: extra.chain.balanceAtomic.toString(),
              claimedAtomic: extra.chain.claimedAtomic.toString(),
            },
          }
        : {}),
    },
    humanLines: [
      ...(funding
        ? [
            `funded first by call ${funding.n}: max_tokens ${funding.call?.maxTokens}  charged ${funding.call?.settledAtomic}  deposit of ${funding.depositedAtomic}  deposit ${funding.call?.depositRead ? `${funding.call.depositRead.outcome}  deposit read ${funding.call.depositRead.ms} ms` : 'none read'}  signed sends ${funding.signedSends}`,
          ]
        : []),
      `${seller}  model ${call?.model ?? ''}`,
      message ? `stop ${stop}  usage ${JSON.stringify(message.usage)}` : `failed ${stop}`,
      `ceiling ${call?.quotedAtomic}  charged ${call?.settledAtomic}${call?.metered ? ' (metered)' : ''}  output ${call?.outputTokens}  reasoning ${call?.reasoningTokens ?? 0}  cached ${call?.cachedInputTokens}`,
      `ms ${call?.ms}  max_tokens ${call?.maxTokens}  corrective 402 ${call?.corrected ? 'yes' : 'no'}${call?.ray ? `  cf-ray ${call.ray}` : ''}`,
      // A stream that did not complete: how much text it kept, and when its last byte came, so a
      // run shows whether it stopped early and idled, or ran to its error. Its cause is the stop.
      ...(call?.cut
        ? [
            `stream cut (${call.cut.end}): ${call.cut.partialBytes} bytes of text kept, ${call.cut.lastByteMs !== undefined ? `last byte at ${call.cut.lastByteMs} ms` : 'no byte came'} of ${call.ms} ms`,
          ]
        : []),
      // The deposit read a streamed call with a deposit makes after its reply; none for a voucher.
      call?.depositRead
        ? `deposit ${call.depositRead.outcome}  deposit read ${call.depositRead.ms} ms`
        : 'deposit none read (a voucher-only call, or the seller named the charge)',
      ...(extra.paid
        ? [
            `${extra.paid.depositedAtomic > 0n ? `paid with a deposit of ${extra.paid.depositedAtomic}` : 'paid by a voucher only (no deposit)'}  signed sends ${extra.paid.signedSends}`,
          ]
        : []),
      ...(extra.chain === undefined
        ? []
        : extra.chain === 'unread'
          ? ['channel on chain not read']
          : [
              `channel on chain after the call: balance ${extra.chain.balanceAtomic}  claimed ${extra.chain.claimedAtomic} (information only: the seller may claim later)`,
            ]),
      ...(notice ? [`seller notice ${notice}`] : []),
      ...(message ? [`text ${JSON.stringify(message.content).slice(0, 400)}`] : []),
    ],
  };
}
