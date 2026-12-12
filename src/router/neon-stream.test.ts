import { expect, it } from 'vitest';
import { messageOf } from './neon-chat';
import { LIVE_THINKING_EVENT, LIVE_TOOL_EVENT } from './model-stream';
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

// Failure caught 2026-12-09: the worker's live row showed nothing of a long Neon reply until the
// whole call had ended. Each piece now gives the row its event before the next piece is read. The
// row is all that gets them: the worker gets the reply whole, from the message it makes.
it('gives the live row each piece as it arrives, and nothing more when the reply ends', async () => {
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
  // The thought gave its size alone; each piece of text gave its event before the next piece was
  // read.
  expect(asked.slice(0, 4)).toEqual([0, 1, 3, 4]);
  expect(events[0]).toEqual({ type: LIVE_THINKING_EVENT, bytes: 'Plan first.'.length });
  expect(JSON.stringify(events)).not.toContain('Plan first');
  expect(events.slice(1, 4)).toEqual([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading ' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'it.' } },
  ]);
  // The tool call's pieces gave its name and their sizes, and the end of the reply gave nothing.
  expect(events.slice(4)).toEqual([
    { type: LIVE_TOOL_EVENT, name: 'Read', bytes: '{"file'.length },
    { type: LIVE_TOOL_EVENT, bytes: '_path":"a.md"}'.length },
  ]);
  const message = messageOf(reply, {}, 'nanogpt');
  expect(message.content).toEqual([
    { type: 'text', text: 'Reading it.' },
    {
      type: 'tool_use',
      id: expect.stringMatching(/^call_/),
      name: 'Read',
      input: { file_path: 'a.md' },
    },
  ]);
});

it('gives the live row a cut reply up to its cut, and reads on when the row throws', async () => {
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
  expect(events.map((event) => event.type)).toEqual([
    'content_block_start',
    'content_block_delta',
    LIVE_TOOL_EVENT,
  ]);
  // The row is display only: an error it throws never ends the read.
  const reply = await readChatStream(body(chunk({ content: 'Whole' }), finish('stop')), {
    relay: () => {
      throw new Error('a display error');
    },
  });
  expect(messageOf(reply, {}, 'nanogpt').content).toEqual([{ type: 'text', text: 'Whole' }]);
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
