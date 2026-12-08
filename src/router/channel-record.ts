import type { ClientChannelStorage } from '@x402/evm/batch-settlement/client';

/**
 * THE CHAIN, NOT THE LOCAL RECORD, SAYS WHAT A CHANNEL HOLDS before a refund is signed. The SDK's
 * local record learns a deposit only from the settlement header of the call that carried it, so
 * a call whose reply never reached the client (a stream the client left, a streamed Neon reply,
 * a crash) leaves the record without that deposit. The SDK then refuses the refund before it
 * sends anything ("channel has no remaining balance"), and no corrective answer can mend it. A
 * record whose balance differs from the chain's is dropped on read, so the SDK rebuilds it from
 * the chain with its own `recoverChannel`. A record that agrees is used as it is.
 *
 * For refunds only: a paid call keeps the SDK's own store, and its corrective 402 mends it.
 */
export function chainCheckedStorage(
  storage: ClientChannelStorage,
  chainBalance: (channelId: `0x${string}`) => Promise<bigint>,
): ClientChannelStorage & { dropped: string[] } {
  const dropped: string[] = [];
  return {
    dropped,
    async get(key) {
      const local = await storage.get(key);
      if (local === undefined) return undefined;
      const onChain = await chainBalance(key as `0x${string}`);
      if (BigInt(local.balance ?? '0') === onChain) return local;
      await storage.delete(key);
      dropped.push(key);
      return undefined;
    },
    set: (key, context) => storage.set(key, context),
    delete: (key) => storage.delete(key),
  };
}
