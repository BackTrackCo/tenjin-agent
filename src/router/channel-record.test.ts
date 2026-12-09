import { InMemoryClientChannelStorage } from '@x402/evm/batch-settlement/client';
import { expect, it } from 'vitest';
import { chainCheckedStorage } from './channel-record';

const id = `0x${'a'.repeat(64)}` as const;

// The refund of a run whose record missed its deposit failed on every pass: the SDK trusted a
// local balance of 0 while the chain held the money.
it('drops a record whose balance the chain does not show, so the SDK rebuilds it', async () => {
  const files = new InMemoryClientChannelStorage();
  await files.set(id, { chargedCumulativeAmount: '0', balance: '0', totalClaimed: '0' });
  const checked = chainCheckedStorage(files, async () => 360_314n);
  expect(await checked.get(id)).toBeUndefined();
  expect(await files.get(id)).toBeUndefined();
  expect(checked.dropped).toEqual([id]);
});

it('keeps a record that agrees with the chain, and reads nothing for a missing one', async () => {
  const files = new InMemoryClientChannelStorage();
  const record = { chargedCumulativeAmount: '189940', balance: '360314' };
  await files.set(id, record);
  let reads = 0;
  const checked = chainCheckedStorage(files, async () => {
    reads++;
    return 360_314n;
  });
  expect(await checked.get(id)).toEqual(record);
  expect(await checked.get(`0x${'b'.repeat(64)}`)).toBeUndefined();
  expect(reads).toBe(1);
  expect(checked.dropped).toEqual([]);
});
