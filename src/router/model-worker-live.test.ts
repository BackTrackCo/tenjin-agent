import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LIVE_THINKING_EVENT, LIVE_TOOL_EVENT, type StreamEvent } from './model-stream';
import type { ModelWorkerLiveUpdate } from './model-worker-activity';
import { LIVE_UPDATE_MS, LiveReply } from './model-worker-live';

const SECRET = 'TOKEN_' + 'x'.repeat(58);
const redact = (text: string) => text.split(SECRET).join('[redacted job secret]');

function reply(options: Partial<ConstructorParameters<typeof LiveReply>[0]> = {}) {
  const reports: ModelWorkerLiveUpdate[] = [];
  const live = new LiveReply({
    report: (update) => reports.push(structuredClone(update)),
    redact,
    hold: () => SECRET.length + 2,
    now: () => Date.now(),
    ...options,
  });
  return { live, reports };
}
const start = (id = 'msg_1', input = 1200): StreamEvent => ({
  type: 'message_start',
  message: { id, usage: { input_tokens: input, cache_read_input_tokens: 300, output_tokens: 1 } },
});
const block = (index: number, content: Record<string, unknown>): StreamEvent => ({
  type: 'content_block_start',
  index,
  content_block: content,
});
const text = (piece: string, index = 0): StreamEvent => ({
  type: 'content_block_delta',
  index,
  delta: { type: 'text_delta', text: piece },
});

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

it('reports at most once each 500 ms, the latest state winning, and once more at the end', () => {
  const { live, reports } = reply();
  live.see(start());
  live.see(block(0, { type: 'text', text: '' }));
  // Fifty pieces over 1 s: the first at once, then one report each window.
  for (let n = 0; n < 50; n++) {
    live.see(text('word' + n + ' ' + 'filler '.repeat(20)));
    vi.advanceTimersByTime(20);
  }
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(reports.length).toBeGreaterThanOrEqual(2);
  expect(reports.length).toBeLessThanOrEqual(1 + Math.ceil(1000 / LIVE_UPDATE_MS) + 1);
  // The last report holds the newest text, all but the held-back end.
  const last = reports.at(-1)!;
  expect(last.live?.state).toBe('writing');
  expect(last.live?.text).toContain('word4');
  expect(last).toMatchObject({ message: 'msg_1', input: 1500 });
  // Output at 4 bytes a token until the seller's own count comes.
  expect(last.output).toBeGreaterThan(1000 / 4);
  live.see({ type: 'message_delta', usage: { output_tokens: 7777 } });
  live.see({ type: 'content_block_stop', index: 0 });
  live.see({ type: 'message_stop' });
  live.end();
  expect(reports.at(-1)).toEqual({ message: 'msg_1', input: 1500, output: 7777 });
  // Pings change nothing: no report for them, and none after the end.
  const count = reports.length;
  live.see({ type: 'ping' });
  vi.advanceTimersByTime(5 * LIVE_UPDATE_MS);
  expect(reports.length).toBe(count);
});

it('never shows a masked value in part, while it arrives or after the kept text is cut', () => {
  const { live, reports } = reply();
  live.see(start());
  live.see(block(0, { type: 'text', text: '' }));
  const shown = () => reports.map((r) => r.live?.text ?? '').join('\n');
  live.see(text('Here is the value: ' + SECRET.slice(0, 20)));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  live.see(text(SECRET.slice(20, 50)));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  live.see(text(SECRET.slice(50) + ' and then the work goes on. '));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  live.see(text('More words follow here. '.repeat(10)));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  // So much text that the start of what is kept falls inside the value.
  // The text kept is the last 2 * 66 + 2048 characters: it then starts 30 characters into the
  // first value, and the masking of the second makes the masked text shorter than that.
  const kept = 2 * (SECRET.length + 2) + 4 * 512;
  live.see(text(SECRET + 'y'.repeat(100) + SECRET + 'y'.repeat(kept - 30 - 100 - SECRET.length)));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  live.see(text('z'.repeat(40)));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  for (let cut = 4; cut < SECRET.length; cut++) expect(shown()).not.toContain(SECRET.slice(-cut));
  expect(shown()).not.toContain(SECRET.slice(0, 8));
  expect(shown()).toContain('[redacted job secret] and then the work goes on.');
  // The bound the activity applies again: each report's text is the end of the block only.
  for (const r of reports) expect((r.live?.text ?? '').length).toBeLessThanOrEqual(4 * 512);
});

it('says the model thinks or writes a call, never with their text', () => {
  const { live, reports } = reply();
  live.see(start());
  live.see(block(0, { type: 'thinking', thinking: '' }));
  live.see({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'PRIVATE_THOUGHT '.repeat(10) },
  });
  // The start was reported at once; what came within its window follows at the window's end.
  expect(reports.at(-1)?.live).toBeUndefined();
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(reports.at(-1)?.live).toEqual({ state: 'thinking' });
  live.see({ type: 'content_block_stop', index: 0 });
  live.see(block(1, { type: 'tool_use', id: 'toolu_1', name: 'Write', input: {} }));
  live.see({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"content":"PRIVATE_FILE' },
  });
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(reports.at(-1)?.live).toEqual({ state: 'tool', name: 'Write' });
  // The thought and the input count as output all the same.
  expect(reports.at(-1)!.output).toBe(Math.ceil((16 * 10 + 24) / 4));
  // A Neon reply's reasoning comes as a display event with its size alone.
  const neon = reply();
  neon.live.see(start('msg_neon_1'));
  neon.live.see({ type: LIVE_THINKING_EVENT, bytes: 400 });
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(neon.reports.at(-1)).toEqual({
    message: 'msg_neon_1',
    input: 1500,
    output: 100,
    live: { state: 'thinking' },
  });
  expect(JSON.stringify([...reports, ...neon.reports])).not.toContain('PRIVATE');
});

// Failure caught in review 2026-12-11: while Neon wrote a tool call, the row still showed the text
// before it and its count stopped, because the worker gets the call only once the reply has ended.
it('names the tool call a Neon reply writes and counts its pieces once, the whole call after them included', () => {
  const { live, reports } = reply();
  live.see(start('msg_neon_2'));
  live.see(block(0, { type: 'text', text: '' }));
  live.see(text('Writing the file.'));
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(reports.at(-1)?.live).toMatchObject({ state: 'writing' });
  live.see({ type: LIVE_TOOL_EVENT, name: 'Write', bytes: 0 });
  live.see({ type: LIVE_TOOL_EVENT, bytes: 400 });
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  // The text block is still open to the worker, but the row says what the model writes now.
  expect(reports.at(-1)).toMatchObject({
    output: Math.ceil((17 + 400) / 4),
    live: { state: 'tool', name: 'Write' },
  });
  // A piece with no name keeps the call named.
  live.see({ type: LIVE_TOOL_EVENT, bytes: 400 });
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(reports.at(-1)).toMatchObject({
    output: Math.ceil((17 + 800) / 4),
    live: { state: 'tool', name: 'Write' },
  });
  // At the reply's end the worker gets the whole call: its input, counted already, is not again.
  live.see({ type: 'content_block_stop', index: 0 });
  live.see(block(1, { type: 'tool_use', id: 'call_1', name: 'Write', input: {} }));
  live.see({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: 'x'.repeat(800) },
  });
  vi.advanceTimersByTime(LIVE_UPDATE_MS);
  expect(reports.at(-1)!.output).toBe(Math.ceil((17 + 800) / 4));
});

it('never throws into the relay: a failed report is skipped and logged once', () => {
  const warned: string[] = [];
  const live = new LiveReply({
    report: () => {
      throw new Error('display failed with PRIVATE text');
    },
    redact,
    hold: () => 10,
    warn: (line) => warned.push(line),
  });
  expect(() => {
    live.see(start());
    live.see(block(0, { type: 'text', text: '' }));
    live.see(text('a'.repeat(100)));
    vi.advanceTimersByTime(LIVE_UPDATE_MS);
    live.see(text('b'));
    vi.advanceTimersByTime(LIVE_UPDATE_MS);
    live.end();
  }).not.toThrow();
  expect(warned).toEqual(['Tenjin worker: the live row skipped an update (Error)']);
  // A masking that throws is skipped the same way.
  const masked = new LiveReply({
    report: () => undefined,
    redact: () => {
      throw new Error('mask');
    },
    hold: () => {
      throw new Error('hold');
    },
    warn: (line) => warned.push(line),
  });
  expect(() => {
    masked.see(block(0, { type: 'text', text: 'x' }));
    masked.see(text('y'));
    masked.end();
  }).not.toThrow();
  // A request with no event reports nothing at its end.
  const idle = reply();
  idle.live.end();
  expect(idle.reports).toEqual([]);
});
