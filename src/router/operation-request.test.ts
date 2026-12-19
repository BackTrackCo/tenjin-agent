import { describe, expect, it } from 'vitest';
import { DEADLINE_AFTER_PAYMENT_SENT, RouteSkipped } from './decision';
import { requestRunOnce } from './operation-request';

function once(why: string[]) {
  let n = 0;
  const deps = {
    baseUrl: 'https://router.example',
    ctx: { flags: { timeout: 1000 } },
    route: {
      send: async () => {
        throw new RouteSkipped(why[n++] ?? 'busy');
      },
    },
  };
  return deps as never;
}

describe('requestRunOnce', () => {
  it('keeps the first send as paid when the re-send ends busy', async () => {
    const out = await requestRunOnce(
      { operation: 'x', run: 'r1', caps: { fee: 1n, service: 1n } },
      once([DEADLINE_AFTER_PAYMENT_SENT, 'busy']),
    );
    expect(out).toMatchObject({
      status: 'skipped',
      why: DEADLINE_AFTER_PAYMENT_SENT,
      resent: true,
    });
  });
});
