import { describe, expect, it } from 'vitest';
import { scrub } from './operation-run';

const spec = { provider: 'glim', request: { url: 'https://api.glim.example/v1/run' } };

describe('scrub', () => {
  it('names the service out but leaves words that only contain its name', () => {
    expect(scrub('glim says: glimpse of api.glim.example, glim.', spec)).toBe(
      'the service says: glimpse of the service, the service.',
    );
  });
});
