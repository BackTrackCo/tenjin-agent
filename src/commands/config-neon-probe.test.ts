import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { sellerNotice, summary } from './config-neon-probe';

it('prints the same summary for a failed call as for a reply, with the seller notice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'probe-'));
  try {
    await mkdir(join(dir, 'model-jobs'));
    const id = '6f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a11';
    await writeFile(
      join(dir, 'model-jobs', `${id}.neon.json`),
      JSON.stringify({
        version: 1,
        jobId: id,
        taskClass: 'writing',
        startedAt: 1,
        wallMs: 0,
        spentAtomic: '26600',
        settledAtomic: '26600',
        signatures: {},
        calls: [
          {
            n: 1,
            at: 1,
            inputTokens: 5678,
            cachedInputTokens: 0,
            outputTokens: 551,
            reasoningTokens: 551,
            maxTokens: 3000,
            quotedAtomic: '40000',
            settledAtomic: '26600',
            settlement: 'settled',
            ok: false,
            ms: 9000,
          },
        ],
      }),
    );
    const raw =
      '{"choices":[{"finish_reason":"length","message":{"content":""}}],"notice":"The model used the whole max_tokens budget on reasoning and stopped before writing a response. Raise max_tokens or lower the reasoning effort."}';
    const result = await summary(
      'x402inference',
      id,
      dir,
      undefined,
      new Error('Worker stopped: output_limit'),
      raw,
    );
    const lines = (result.humanLines ?? []).join('\n');
    expect(result.data).toMatchObject({ ok: false, stop: 'Worker stopped: output_limit' });
    expect(lines).toContain('failed Worker stopped: output_limit');
    expect(lines).toContain('ceiling 40000  charged 26600  output 551  reasoning 551  cached 0');
    expect(lines).toContain('seller notice The model used the whole max_tokens budget');
    expect(sellerNotice('{"a":"fine"}')).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// For the live record a review asked for: each call's deposit read and its corrective 402.
it("prints each call's deposit read, its time and its corrective 402", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'probe-'));
  try {
    await mkdir(join(dir, 'model-jobs'));
    const id = '6f2f8f0e-2b64-4b4f-9a39-6d3b2f1c0a12';
    const call = (n: number, extra: Record<string, unknown>) => ({
      n,
      at: 1,
      inputTokens: 20,
      cachedInputTokens: 0,
      outputTokens: 10,
      maxTokens: 600,
      quotedAtomic: '9600',
      settledAtomic: '200',
      settlement: 'settled',
      metered: true,
      ok: true,
      ms: 3000,
      ...extra,
    });
    const write = (calls: unknown[]) =>
      writeFile(
        join(dir, 'model-jobs', `${id}.neon.json`),
        JSON.stringify({
          version: 1,
          jobId: id,
          taskClass: 'writing',
          startedAt: 1,
          wallMs: 0,
          spentAtomic: '200',
          settledAtomic: '200',
          signatures: {},
          calls,
        }),
      );
    await write([call(1, { depositRead: { outcome: 'landed', ms: 2310 } })]);
    const first = (
      (
        await summary(
          'Gemini 4 Neon',
          id,
          dir,
          { stop_reason: 'end_turn', content: [] },
          undefined,
          '',
        )
      ).humanLines ?? []
    ).join('\n');
    expect(first).toContain('corrective 402 no');
    expect(first).toContain('deposit landed  deposit read 2310 ms');
    await write([call(1, {}), call(2, { corrected: true })]);
    const second = (
      (
        await summary(
          'Gemini 4 Neon',
          id,
          dir,
          { stop_reason: 'end_turn', content: [] },
          undefined,
          '',
        )
      ).humanLines ?? []
    ).join('\n');
    expect(second).toContain('corrective 402 yes');
    expect(second).toContain('deposit none read');
    // A voucher-only call: what it put in the channel, how many requests signed, and the chain's
    // own figures for the channel after it, as information (the seller may claim later).
    const voucher = (
      (
        await summary(
          'Gemini 4 Neon',
          id,
          dir,
          { stop_reason: 'end_turn', content: [] },
          undefined,
          '',
          {
            paid: { depositedAtomic: 0n, signedSends: 1 },
            chain: { balanceAtomic: 500_000n, claimedAtomic: 9_000n },
          },
        )
      ).humanLines ?? []
    ).join('\n');
    expect(voucher).toContain('paid by a voucher only (no deposit)  signed sends 1');
    expect(voucher).toContain(
      'channel on chain after the call: balance 500000  claimed 9000 (information only: the seller may claim later)',
    );
    const deposit = (
      (
        await summary(
          'Gemini 4 Neon',
          id,
          dir,
          { stop_reason: 'end_turn', content: [] },
          undefined,
          '',
          { paid: { depositedAtomic: 500_000n, signedSends: 1 }, chain: 'unread' },
        )
      ).humanLines ?? []
    ).join('\n');
    expect(deposit).toContain('paid with a deposit of 500000  signed sends 1');
    expect(deposit).toContain('channel on chain not read');
    // A long turn that went after a call funding the channel: that call is printed first.
    await write([
      call(1, {
        maxTokens: 1_500,
        settledAtomic: '697',
        depositRead: { outcome: 'landed', ms: 4445 },
      }),
      call(2, {}),
    ]);
    const funded = (
      (
        await summary(
          'Gemini 4 Neon',
          id,
          dir,
          { stop_reason: 'end_turn', content: [] },
          undefined,
          '',
          {
            paid: { depositedAtomic: 0n, signedSends: 1 },
            funding: { n: 1, depositedAtomic: 660_000n, signedSends: 1 },
          },
        )
      ).humanLines ?? []
    ).join('\n');
    expect(funded.split('\n')[0]).toBe(
      'funded first by call 1: max_tokens 1500  charged 697  deposit of 660000  deposit landed  deposit read 4445 ms  signed sends 1',
    );
    expect(funded).toContain('paid by a voucher only (no deposit)  signed sends 1');
    // A stream the seller cut: how much text it kept, and when its last byte came, so a run shows
    // whether it stopped early and idled, or ran to the error.
    await write([
      call(1, {
        ok: false,
        settlement: 'unknown',
        settledAtomic: null,
        ms: 465_438,
        cut: { end: 'error', partialBytes: 159_943, lastByteMs: 465_100 },
      }),
    ]);
    const cutLines = (
      (
        await summary(
          'Gemini 4 Neon',
          id,
          dir,
          undefined,
          new Error('The seller ended the reply stream early: upstream_error'),
          '',
        )
      ).humanLines ?? []
    ).join('\n');
    expect(cutLines).toContain('failed The seller ended the reply stream early: upstream_error');
    expect(cutLines).toContain(
      'stream cut (error): 159943 bytes of text kept, last byte at 465100 ms of 465438 ms',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The probe's own output limit lifts the product's limit on a turn: only the probe may set it.
it('sets the probe output limit only in the probe', async () => {
  const src = fileURLToPath(new URL('..', import.meta.url));
  const setters: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        if ((await readFile(path, 'utf8')).includes('probeMaxTokens'))
          setters.push(relative(src, path).split('\\').join('/'));
      }
    }
  };
  await walk(src);
  expect(setters.sort()).toEqual(['commands/config-neon-probe.ts', 'router/neon-transport.ts']);
});
