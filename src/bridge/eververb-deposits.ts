import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hex } from 'viem';
import type { CommandContext } from '../context';
import { CliError } from '../lib/errors';
import { lockSupport } from '../lib/held-lock';
import { resolveContextSettings } from '../lib/settings';
import { resolveWalletProvider } from '../lib/wallet';
import { readWalletRecord } from '../lib/wallet/store';
import { payerDir } from '../router/fee';
import { legacySharedInferenceChannel, modelChannelDir } from '../router/model-channel';
import { ModelJobStore } from '../router/model-job';
import { ModelRefundJournal, readModelRefundSummary } from '../router/model-refund';
import { NeonRefunds } from '../router/neon-refund';
import { BatchSeller } from '../router/neon-seller';
import { resolveNeonVoucherCalls } from '../router/neon-transport';
import { chainReader, chainRefundReads } from '../router/routing-payer';
import { refundModelRoutingLane } from './model-routing-refund';

/**
 * NO DEPOSIT LEFT BEHIND. Before anything moves, every deposit Tenjin holds
 * that EverVerb could not spend is refunded to the wallet, through the
 * cooperative refunds Tenjin already has, and the move waits for each to be
 * confirmed. A refund still pending, or one that fails, fails the move: Tenjin
 * keeps working and the move is tried again on a later day.
 *
 * 1. Subagent inference runs: each run's channel (`ModelRefundJournal`), and
 *    the two shared channels of earlier dev builds (`reclaimSharedCredit`).
 * 2. Neon jobs: each channel's cooperative refund (`NeonRefunds.retry`), with
 *    no chain, so no timed withdrawal starts and no gas is spent.
 * 3. The routing deposit (the tool lane, on the SDK's default salt) is not
 *    refunded: the copy carries `router/fee/<address>/` to EverVerb, which
 *    derives the same channel and keeps spending it.
 * 4. The model-routing deposit: refunded (`model-routing-refund.ts`).
 *
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

/**
 * A refund this pass could not finish, with what it holds when that is known
 * without another chain read (a subagent run's last reading, a model-routing
 * channel's balance above its claims).
 */
export class DepositsLeft extends Error {
  constructor(
    message: string,
    readonly atomic?: bigint,
  ) {
    super(message);
    this.name = 'DepositsLeft';
  }
}

/** What can be found without unlocking the wallet: whether any refund is needed at all. */
async function anyDeposit(
  dataDir: string,
  origin: string,
  address: string,
  neon: Pick<NeonRefunds, 'entries'>,
): Promise<boolean> {
  const summary = await readModelRefundSummary(dataDir, origin, address);
  if (summary.pending > 0 || summary.pendingElsewhere.length > 0) return true;
  const files = async (dir: string) =>
    (await readdir(join(dir, 'client')).catch(() => [] as string[])).some((n) =>
      n.endsWith('.json'),
    );
  for (const slot of [0, 1] as const) {
    const dir = join(
      payerDir(dataDir, address),
      'model-inference',
      legacySharedInferenceChannel(origin, slot).id,
    );
    if (await files(dir)) return true;
  }
  if (await files(modelChannelDir(dataDir, address, 'model-routing', origin))) return true;
  return (await neon.entries()).some(
    (e) => e.state !== 'refunded' && e.state !== 'empty' && e.state !== 'withdrawn',
  );
}

/** The refunders, each a seam: tests answer them without a chain or a router. */
export interface DepositSeams {
  neon?: Pick<NeonRefunds, 'entries' | 'retry'>;
  journal?: Pick<ModelRefundJournal, 'recoverPending' | 'reclaimSharedCredit'>;
  routing?: (dataDir: string, origin: string, address: string) => Promise<unknown>;
}

export async function refundDeposits(ctx: CommandContext, seams: DepositSeams = {}): Promise<void> {
  const wallet = await readWalletRecord(ctx.dataDir).catch(() => null);
  // No wallet, no deposit.
  if (wallet === null) return;
  const address = wallet.address.toLowerCase();
  const settings = await resolveContextSettings(ctx);
  const origin = new URL(settings.baseUrl).origin;
  const provider = resolveWalletProvider(ctx, {});
  const refunds =
    seams.neon ??
    new NeonRefunds({
      dataDir: ctx.dataDir,
      live: (jobId) => new ModelJobStore(ctx.dataDir).runnerLive(jobId),
      resolve: (finished) => resolveNeonVoucherCalls(ctx.dataDir, finished),
      payer: (terms, salt) =>
        new BatchSeller({
          dataDir: ctx.dataDir,
          terms,
          ...(salt ? { salt: salt as Hex } : {}),
          provider,
          admit: async () => {
            throw new CliError('POLICY_REFUSED', 'A refund deposits nothing.');
          },
          readContract: chainReader(settings.rpcUrl),
        }),
    });
  if (!(await anyDeposit(ctx.dataDir, origin, address, refunds))) return;
  const lock = lockSupport();
  if (!lock.ok) throw new Error(`refunds need a lock this Node cannot take (${lock.reason})`);
  const deps = {
    getSigner: () => provider.getSigner(),
    readContract: chainReader(settings.rpcUrl),
    ...chainRefundReads(settings.rpcUrl),
  };

  // 1. Subagent inference: every run's channel, then the old shared ones.
  const journal = seams.journal ?? new ModelRefundJournal(ctx.dataDir, origin, deps);
  await journal.recoverPending();
  const summary = await readModelRefundSummary(ctx.dataDir, origin, address);
  if (summary.pendingElsewhere.length > 0) {
    throw new DepositsLeft(
      `a subagent refund is pending at ${summary.pendingElsewhere[0]!.origin}, which is not the configured router`,
    );
  }
  if (summary.pending > 0) {
    const held = summary.waiting.reduce((sum, w) => sum + BigInt(w.held.atomic), 0n);
    throw new DepositsLeft(
      `${summary.pending} subagent refunds are still pending`,
      held > 0n ? held : undefined,
    );
  }
  const legacy = await journal.reclaimSharedCredit();
  const open = legacy.find(
    ({ result }) => !['none', 'refunded', 'closed', 'no_balance'].includes(result.state),
  );
  if (open !== undefined)
    throw new DepositsLeft('an old shared subagent channel is not refunded yet');

  // 2. Neon: the cooperative refund only.
  const neon = await refunds.retry();
  const left = neon.find(
    (e) => e.state !== 'refunded' && e.state !== 'empty' && e.state !== 'withdrawn',
  );
  if (left !== undefined) {
    throw new DepositsLeft(
      `a Neon channel at ${new URL(left.terms.url).host} is ${left.state}${left.note ? ` (${left.note})` : ''}`,
    );
  }

  // 4. Model routing, to the router it was opened at.
  await (seams.routing ?? ((d, o, a) => refundModelRoutingLane(d, o, a, deps)))(
    ctx.dataDir,
    origin,
    address,
  );
}
