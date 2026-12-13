import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureCtx } from '../context-test-utils';
import { createLocalWallet } from '../lib/wallet/local';
import { modelChannelDir } from '../router/model-channel';
import type { ChannelEntry } from '../router/neon-refund';
import { refundDeposits, type DepositSeams } from './eververb-deposits';

/**
 * NO DEPOSIT LEFT BEHIND: the move goes on only once every deposit EverVerb
 * could not spend is refunded. Each refunder is a seam here; each pending or
 * failed refund must stop the move before the model-routing refund, which
 * runs last.
 */

const ORIGIN = 'https://tenjin.sh';
let dataDir: string;
let ADDRESS: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'eververb-deposits-'));
  // Its passphrase is kept nowhere: a step that unlocked the wallet would fail.
  ADDRESS = (await createLocalWallet(dataDir, 'not-kept-anywhere')).address.toLowerCase();
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const neonEntry = (state: string, note?: string) =>
  ({
    key: 'k',
    terms: { url: 'https://neon.test/x' },
    jobIds: [],
    state,
    ...(note ? { note } : {}),
  }) as unknown as ChannelEntry;

function seams(o: { neon?: ChannelEntry[]; legacy?: string[] } = {}) {
  const routing = vi.fn(async () => []);
  const journal = {
    recoverPending: vi.fn(async () => undefined),
    reclaimSharedCredit: vi.fn(async () =>
      (o.legacy ?? []).map((state, slot) => ({ slot, channelId: '0x', result: { state } })),
    ),
  };
  const entries = o.neon ?? [];
  const neon = { entries: vi.fn(async () => entries), retry: vi.fn(async () => entries) };
  return { routing, journal, neon, all: { routing, journal, neon } as unknown as DepositSeams };
}

/** A model-routing channel record, so the move has a deposit to refund. */
async function routingChannel() {
  const dir = join(modelChannelDir(dataDir, ADDRESS, 'model-routing', ORIGIN), 'client');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `0x${'1'.repeat(64)}.json`), '{}');
}

it('asks nothing of a machine with no deposits, and never unlocks the wallet', async () => {
  const { ctx } = captureCtx(dataDir);
  const s = seams();
  await refundDeposits(ctx, s.all);
  expect(s.journal.recoverPending).not.toHaveBeenCalled();
  expect(s.routing).not.toHaveBeenCalled();
});

it('refunds every lane, model routing last, when each comes back refunded', async () => {
  await routingChannel();
  const { ctx } = captureCtx(dataDir);
  const s = seams({ neon: [neonEntry('refunded')], legacy: ['none', 'refunded'] });
  await refundDeposits(ctx, s.all);
  expect(s.journal.recoverPending).toHaveBeenCalled();
  expect(s.neon.retry).toHaveBeenCalledWith();
  expect(s.routing).toHaveBeenCalledWith(dataDir, ORIGIN, ADDRESS);
});

it('stops the move while an old shared subagent channel is not refunded', async () => {
  await routingChannel();
  const { ctx } = captureCtx(dataDir);
  const s = seams({ legacy: ['pending'] });
  await expect(refundDeposits(ctx, s.all)).rejects.toThrow(/old shared subagent channel/);
  expect(s.routing).not.toHaveBeenCalled();
});

it('stops the move while a Neon channel is not refunded, naming it', async () => {
  const { ctx } = captureCtx(dataDir);
  const s = seams({ neon: [neonEntry('pending', 'a job is still running')] });
  await expect(refundDeposits(ctx, s.all)).rejects.toThrow(
    'a Neon channel at neon.test is pending (a job is still running)',
  );
  expect(s.routing).not.toHaveBeenCalled();
});

it('stops the move when the model-routing refund fails', async () => {
  await routingChannel();
  const { ctx } = captureCtx(dataDir);
  const s = seams();
  s.routing.mockRejectedValueOnce(new Error('the router gave no refund receipt'));
  await expect(refundDeposits(ctx, s.all)).rejects.toThrow('the router gave no refund receipt');
});
