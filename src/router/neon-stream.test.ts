import { expect, it } from 'vitest';
import { messageOf } from './neon-chat';
import { isDisplayEvent, LIVE_THINKING_EVENT, LIVE_TOOL_EVENT } from './model-stream';
import { NeonStreamCut, readChatStream } from './neon-stream';

/** A body that yields each piece as one chunk of bytes, then ends. */
function body(...pieces: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
}

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;
const finish = (reason: string) =>
  `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`;
const usage = `data: ${JSON.stringify({ id: 'c1', choices: [], usage: { prompt_tokens: 300, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 4 } } })}\n\n`;

// A long Neon reply sent whole was cut by the seller's edge at 127 s; streamed, it must come back
// as the same chat completion the whole answer was, so `messageOf` converts it unchanged.
it('puts a streamed reply back together as the whole answer, split anywhere and with CRLF', async () => {
  const stream = [
    ': keep\r\n\r\n',
    chunk({ role: 'assistant', reasoning_content: 'Plan ' }),
    chunk({ reasoning_content: 'first.' }),
    chunk({ content: 'Hello' }),
    chunk({ content: ', world' }),
    finish('stop'),
    usage,
    'data: [DONE]\n\n',
  ]
    .join('')
    .replace(/\n/g, '\r\n');
  // Split into pieces of 7 bytes: frames and lines arrive across chunks.
  const pieces = stream.match(/[\s\S]{1,7}/g)!;
  let activity = 0;
  const reply = await readChatStream(body(...pieces), { onActivity: () => activity++ });
  expect(activity).toBe(pieces.length);
  expect(reply).toMatchObject({
    choices: [
      {
        message: { role: 'assistant', content: 'Hello, world', reasoning_content: 'Plan first.' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 300, completion_tokens: 12 },
  });
  expect(messageOf(reply, {}, 'nanogpt')).toMatchObject({
    content: [{ type: 'text', text: 'Hello, world' }],
  });
});

it('joins tool calls by their index, arguments in pieces, extra fields kept', async () => {
  const reply = await readChatStream(
    body(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'Read', arguments: '{"file' },
            extra_content: { google: { thought_signature: 'sig' } },
          },
        ],
      }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '_path":"a.md"}' } }] }),
      chunk({
        tool_calls: [
          { index: 1, id: 'call_2', type: 'function', function: { name: 'Ls', arguments: '{}' } },
        ],
      }),
      finish('tool_calls'),
      'data: [DONE]\n\n',
    ),
  );
  const message = (reply.choices as { message: { tool_calls: unknown[] } }[])[0]!.message;
  expect(message.tool_calls).toEqual([
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'Read', arguments: '{"file_path":"a.md"}' },
      extra_content: { google: { thought_signature: 'sig' } },
    },
    { id: 'call_2', type: 'function', function: { name: 'Ls', arguments: '{}' } },
  ]);
});

// A tool call index is the seller's number. Used as an array index, a very large one made an array
// of about four billion slots, and the scan of it at the end of the reply froze the process.
it('reads a tool call at a very large or a bad index at once, in index order', async () => {
  const started = Date.now();
  const reply = await readChatStream(
    body(
      chunk({ tool_calls: [{ index: 2 ** 32 - 2, id: 'call_far', function: { name: 'Far' } }] }),
      chunk({ tool_calls: [{ index: 3, id: 'call_near', function: { name: 'Near' } }] }),
      chunk({ tool_calls: [{ index: -1, id: 'call_bad', function: { name: 'Bad' } }] }),
      finish('tool_calls'),
      'data: [DONE]\n\n',
    ),
  );
  expect(Date.now() - started).toBeLessThan(2_000);
  const message = (reply.choices as { message: { tool_calls: unknown[] } }[])[0]!.message;
  expect(message.tool_calls).toEqual([
    { id: 'call_near', function: { name: 'Near' } },
    { id: 'call_far', function: { name: 'Far' } },
    // An index that is not a whole number of zero or more is read as a new call after the others.
    { id: 'call_bad', function: { name: 'Bad' } },
  ]);
});

// The seller's documented break after its 200 has left: an in-band error frame.
it('throws an error frame as a cut that keeps the text received, and tells a timeout apart', async () => {
  const cut = await readChatStream(
    body(
      chunk({ content: 'Half an ans' }),
      'event: error\ndata: {"error":{"code":"upstream_timeout","message":"provider timed out"}}\n\n',
    ),
  ).catch((error: unknown) => error);
  expect(cut).toBeInstanceOf(NeonStreamCut);
  expect(cut).toMatchObject({ end: 'error', partial: 'Half an ans', timedOut: true });
  const other = await readChatStream(
    body('event: error\ndata: {"error":{"code":"content_filter"}}\n\n'),
  ).catch((error: unknown) => error);
  expect(other).toMatchObject({ end: 'error', timedOut: false });
  // Live 2026-12-09: the model's own stream broke after 465 s of output. That is not time.
  const broke = await readChatStream(
    body(
      'event: error\ndata: {"error":{"code":"upstream_error","message":"upstream stream failed part-way through; output is incomplete"}}\n\n',
    ),
  ).catch((error: unknown) => error);
  expect(broke).toMatchObject({ end: 'error', timedOut: false });
});

it('treats a close before [DONE] and with no finish reason as lost, and one after it as complete', async () => {
  await expect(readChatStream(body(chunk({ content: 'cut' })))).rejects.toMatchObject({
    end: 'lost',
    partial: 'cut',
  });
  await expect(
    readChatStream(body(chunk({ content: 'ok' }), finish('stop'))),
  ).resolves.toMatchObject({ choices: [{ finish_reason: 'stop' }] });
});

it('ends a stream past its byte limit, and names an idle cut by its signal', async () => {
  await expect(
    readChatStream(body(chunk({ content: 'x'.repeat(200) })), { maxBytes: 100 }),
  ).rejects.toMatchObject({ end: 'too_large' });
  const idle = new AbortController();
  const stalled = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk({ content: 'slow' })));
      idle.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
    },
  });
  const read = readChatStream(stalled, { idle: idle.signal });
  idle.abort();
  await expect(read).rejects.toMatchObject({ end: 'idle', partial: 'slow', timedOut: true });
});

/** A body that gives one piece each time it is read, and tells how many events had been relayed
 *  when each read was asked for. */
function paced(pieces: string[], relayed: () => number, asked: number[]) {
  const encoder = new TextEncoder();
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      asked.push(relayed());
      if (next < pieces.length) controller.enqueue(encoder.encode(pieces[next++]));
      else controller.close();
    },
  });
}

// Failure caught 2026-12-09: a Neon reply reached the worker's child only once the whole call had
// ended, so Claude Code's own wait for the first byte ran out at 360 s and it sent the same turn
// again, a second paid call. The child now reads the text as it arrives, and the tool calls once
// the reply has ended, with the ids the whole reply gives them, so their thought signatures stay
// keyed by the ids the child sends back.
it('relays the text as it arrives and each tool call whole at the end, with the ids of the reply', async () => {
  const events: Record<string, unknown>[] = [];
  const asked: number[] = [];
  const reply = await readChatStream(
    paced(
      [
        chunk({ role: 'assistant', reasoning_content: 'Plan first.' }),
        chunk({ content: 'Reading ' }),
        chunk({ content: 'it.' }),
        chunk({
          tool_calls: [
            {
              index: 0,
              type: 'function',
              function: { name: 'Read', arguments: '{"file' },
              extra_content: { google: { thought_signature: 'sig' } },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '_path":"a.md"}' } }] }),
        finish('tool_calls'),
        usage,
        'data: [DONE]\n\n',
      ],
      () => events.length,
      asked,
    ),
    { relay: (event) => events.push(event) },
  );
  // The thought gave its size alone, as a display event the bridge never gives the child; each
  // piece of text gave its event before the next piece was read.
  expect(asked.slice(0, 4)).toEqual([0, 1, 3, 4]);
  expect(events[0]).toEqual({ type: LIVE_THINKING_EVENT, bytes: 'Plan first.'.length });
  expect(JSON.stringify(events)).not.toContain('Plan first');
  expect(events.slice(1, 4)).toEqual([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading ' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'it.' } },
  ]);
  const carry = {};
  const message = messageOf(reply, carry, 'nanogpt');
  const use = (message.content as { type: string; id?: string }[]).find(
    (block) => block.type === 'tool_use',
  )!;
  expect(use.id).toMatch(/^call_/);
  // The tool call's pieces gave its name and their sizes as display events as they arrived; the
  // child got the call whole once the reply ended.
  expect(events.slice(4, 6)).toEqual([
    { type: LIVE_TOOL_EVENT, name: 'Read', bytes: '{"file'.length },
    { type: LIVE_TOOL_EVENT, bytes: '_path":"a.md"}'.length },
  ]);
  expect(events.slice(6)).toEqual([
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: use.id, name: 'Read', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"file_path":"a.md"}' },
    },
    { type: 'content_block_stop', index: 1 },
  ]);
  // The child holds the message the whole reply gives, and the signature is kept by its id.
  expect(message.content).toEqual([
    { type: 'text', text: 'Reading it.' },
    { type: 'tool_use', id: use.id, name: 'Read', input: { file_path: 'a.md' } },
  ]);
  expect(carry).toEqual({ [use.id!]: { extra_content: { google: { thought_signature: 'sig' } } } });
});

it('leaves a cut reply relayed up to its text, with no tool call, and a bad tool call unrelayed', async () => {
  const events: Record<string, unknown>[] = [];
  const cut = await readChatStream(
    body(
      chunk({ content: 'Half' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Read' } }] }),
      'event: error\ndata: {"error":{"code":"upstream_error"}}\n\n',
    ),
    { relay: (event) => events.push(event) },
  ).catch((error: unknown) => error);
  expect(cut).toMatchObject({ end: 'error', partial: 'Half' });
  const child = (all: Record<string, unknown>[]) =>
    all.filter((event) => !isDisplayEvent(event as never));
  expect(child(events).map((event) => event.type)).toEqual([
    'content_block_start',
    'content_block_delta',
  ]);
  // A tool call whose arguments are not an object makes the reply invalid: no tool is given.
  const bad: Record<string, unknown>[] = [];
  await readChatStream(
    body(
      chunk({
        tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Read', arguments: '[1]' } }],
      }),
      finish('tool_calls'),
    ),
    {
      relay: (event) => {
        bad.push(event);
        throw new Error('a closed socket');
      },
    },
  );
  expect(child(bad)).toEqual([]);
});

// Failure caught in review 2026-12-11: while Neon wrote a tool call, its live row still showed the
// text before it and its token count stopped, because the child gets the call only once the reply
// has ended. Each piece now gives the row the call's name and the piece's size, never its text.
it('gives each piece of a tool call a display event of its name and size, never its arguments', async () => {
  const events: Record<string, unknown>[] = [];
  const asked: number[] = [];
  await readChatStream(
    paced(
      [
        chunk({ content: 'Writing the file.' }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'Write', arguments: '' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"content":"secret ' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'body"}' } }] }),
        chunk({
          tool_calls: [{ index: 1, id: 'call_2', function: { name: 'Ls', arguments: '{}' } }],
        }),
        finish('tool_calls'),
      ],
      () => events.length,
      asked,
    ),
    { relay: (event) => events.push(event) },
  );
  const display = events.filter((event) => event.type === LIVE_TOOL_EVENT);
  expect(display).toEqual([
    { type: LIVE_TOOL_EVENT, name: 'Write', bytes: 0 },
    { type: LIVE_TOOL_EVENT, bytes: '{"content":"secret '.length },
    { type: LIVE_TOOL_EVENT, bytes: 'body"}'.length },
    { type: LIVE_TOOL_EVENT, name: 'Ls', bytes: 2 },
  ]);
  expect(JSON.stringify(display)).not.toContain('secret');
  // Each was given as its piece arrived, before the next piece was read.
  expect(asked.slice(1, 6)).toEqual([2, 3, 4, 5, 6]);
});

it('gives a thought sent under both names one display event of its size', async () => {
  const events: Record<string, unknown>[] = [];
  await readChatStream(
    body(
      chunk({ reasoning_content: 'Think.', reasoning: 'Think.' }),
      chunk({ reasoning: 'More' }),
      chunk({ reasoning_content: '' }),
      chunk({ content: 'Done.' }),
      finish('stop'),
    ),
    { relay: (event) => events.push(event) },
  );
  expect(events.filter((event) => event.type === LIVE_THINKING_EVENT)).toEqual([
    { type: LIVE_THINKING_EVENT, bytes: 6 },
    { type: LIVE_THINKING_EVENT, bytes: 4 },
  ]);
});
