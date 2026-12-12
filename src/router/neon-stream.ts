import { isRecord } from '../lib/guards';
import { LIVE_THINKING_EVENT, LIVE_TOOL_EVENT, type StreamEvent } from './model-stream';
import { toolUses } from './neon-chat';

/**
 * THE NEON SELLER'S STREAMED REPLY, read as it arrives and put back together as the one chat
 * completion a whole answer would have been, so the reply is converted by the same code
 * (`messageOf`) either way. A streamed reply exists because the seller's edge ends a request
 * that sends no byte for about 127 s, and a long whole answer sends none until it is done.
 *
 * The stream is OpenAI's chat-completion stream: `data:` frames of `chat.completion.chunk`
 * objects, a last chunk with `usage` when the request asked for it, then `data: [DONE]`. A
 * stream that breaks after its 200 has left carries an in-band `event: error` frame instead,
 * since the status can no longer change.
 */

/** How a streamed reply ended where it did not complete. */
export type NeonStreamEnd = 'error' | 'lost' | 'idle' | 'too_large';

/** A stream that did not complete: why, and the text that had arrived by then. */
export class NeonStreamCut extends Error {
  /** The edge's request id of the reply (`cf-ray`), where the seller sent one. */
  ray?: string;
  constructor(
    readonly end: NeonStreamEnd,
    /** The answer text and thought that arrived before the cut, never the answer. */
    readonly partial: string,
    detail?: string,
  ) {
    super(`The Neon reply stream ${END_TEXT[end]}${detail ? `: ${detail}` : ''}`);
  }
  /** Whether the cut says that time ran out, here or at the seller. */
  get timedOut(): boolean {
    return this.end === 'idle' || (this.end === 'error' && TIMEOUT_WORDS.test(this.message));
  }
}

const END_TEXT: Record<NeonStreamEnd, string> = {
  error: 'carried an error',
  lost: 'closed before it ended',
  idle: 'sent nothing for too long',
  too_large: 'grew past its size limit',
};
// A broken stream of the model behind the seller (`upstream_error: upstream stream failed
// part-way through`) is not time: only words of time are.
const TIMEOUT_WORDS = /time[d ]?out|timed out|deadline/i;

/** The most bytes of frames one reply may carry: a full turn is a few megabytes of them. */
export const NEON_STREAM_MAX_BYTES = 64 * 1024 * 1024;

/** Message fields whose stream deltas are pieces of one string. */
const TEXT_FIELDS = new Set(['content', 'reasoning_content', 'reasoning', 'refusal']);

type Assembled = {
  head: Record<string, unknown>;
  message: Record<string, unknown>;
  /**
   * The tool calls by their index. The index is the seller's number: in an array, a very large one
   * makes an array of that length, which the scan at the end of the reply walks slot by slot.
   */
  toolCalls: Map<number, Record<string, unknown>>;
  /** The index a piece with no usable index of its own gets: one past the largest seen. */
  nextCall: number;
  finishReason?: unknown;
  usage?: unknown;
};

/** Joins one delta into the message: text pieces appended, tool calls joined by their index. */
function absorb(into: Assembled, chunk: Record<string, unknown>) {
  for (const [key, value] of Object.entries(chunk))
    if (key !== 'choices' && key !== 'usage' && !(key in into.head)) into.head[key] = value;
  if (isRecord(chunk.usage)) into.usage = chunk.usage;
  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  if (!isRecord(choice)) return;
  if (choice.finish_reason !== null && choice.finish_reason !== undefined)
    into.finishReason = choice.finish_reason;
  const delta = isRecord(choice.delta) ? choice.delta : undefined;
  if (!delta) return;
  for (const [key, value] of Object.entries(delta)) {
    if (value === null || value === undefined) continue;
    if (key === 'tool_calls' && Array.isArray(value)) {
      for (const piece of value) if (isRecord(piece)) joinToolCall(into, piece);
    } else if (TEXT_FIELDS.has(key) && typeof value === 'string') {
      into.message[key] = (typeof into.message[key] === 'string' ? into.message[key] : '') + value;
    } else if (Array.isArray(value) && Array.isArray(into.message[key])) {
      into.message[key] = [...(into.message[key] as unknown[]), ...value];
    } else {
      into.message[key] = value;
    }
  }
}

/** One tool call's pieces: its id, type and name once, its arguments in pieces, other fields kept. */
function joinToolCall(into: Assembled, piece: Record<string, unknown>) {
  const index =
    Number.isSafeInteger(piece.index) && (piece.index as number) >= 0
      ? (piece.index as number)
      : into.nextCall;
  if (index >= into.nextCall) into.nextCall = index + 1;
  let call = into.toolCalls.get(index);
  if (!call) into.toolCalls.set(index, (call = {}));
  for (const [key, value] of Object.entries(piece)) {
    if (key === 'index' || value === null || value === undefined) continue;
    if (key === 'function' && isRecord(value)) {
      const fn = (isRecord(call.function) ? call.function : (call.function = {})) as Record<
        string,
        unknown
      >;
      if (typeof value.name === 'string' && value.name) fn.name = value.name;
      if (typeof value.arguments === 'string')
        fn.arguments = (typeof fn.arguments === 'string' ? fn.arguments : '') + value.arguments;
      for (const [k, v] of Object.entries(value))
        if (k !== 'name' && k !== 'arguments' && v !== undefined) fn[k] = v;
    } else {
      call[key] = value;
    }
  }
}

/** The text a cut stream leaves: the thought, then the answer, as they arrived. */
function partialOf(into: Assembled): string {
  const parts = [into.message.reasoning_content, into.message.reasoning, into.message.content];
  return parts
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join('\n\n');
}

/**
 * THE CHILD'S EVENTS OF A STREAMED REPLY, as soon as each can be known: the answer's text as it
 * arrives, in one `text` block, then each tool call whole once the reply has ended. That is the
 * block order `messageOf` gives the whole reply, so the child holds the same message either
 * way. The thought goes to no event of the child's: it stays in the reply, where `messageOf`
 * keeps the signatures the next request needs. Its size alone goes to the worker's live row,
 * as a display event the bridge never writes to the child (`LIVE_THINKING_EVENT`), so the row
 * can say the model thinks. A tool call's name and the size of each piece of its arguments go
 * there the same way as they arrive (`LIVE_TOOL_EVENT`), so the row can name the call the model
 * writes while the child still waits for it whole. `message_start`, the stop reason and the usage
 * are the bridge's own (`model-worker.ts`): it opens the reply before the call is sent, and closes
 * it from the message the call returns.
 */
class Relay {
  private next = 0;
  private open: number | null = null;
  constructor(private readonly to: (event: StreamEvent) => void) {}
  /** What the child is given never ends the call: the call runs on to its receipt. */
  private emit(event: StreamEvent) {
    try {
      this.to(event);
    } catch {
      // Display only.
    }
  }
  text(piece: string) {
    if (piece === '') return;
    if (this.open === null) {
      this.open = this.next++;
      this.emit({
        type: 'content_block_start',
        index: this.open,
        content_block: { type: 'text', text: '' },
      });
    }
    this.emit({
      type: 'content_block_delta',
      index: this.open,
      delta: { type: 'text_delta', text: piece },
    });
  }
  /** The seller's reasoning arrived: its size, for the live row only. */
  thinking(piece: string) {
    if (piece !== '')
      this.emit({ type: LIVE_THINKING_EVENT, bytes: Buffer.byteLength(piece) } as StreamEvent);
  }
  /** A piece of a tool call arrived: its name once given and its arguments' size, for the live row only. */
  tool(name: unknown, args: unknown) {
    const named = typeof name === 'string' && name !== '' ? name : undefined;
    const bytes = typeof args === 'string' ? Buffer.byteLength(args) : 0;
    if (named !== undefined || bytes > 0)
      this.emit({
        type: LIVE_TOOL_EVENT,
        ...(named !== undefined ? { name: named } : {}),
        bytes,
      } as StreamEvent);
  }
  /** The reply ended whole: the text block closes, and each tool call is given in order. */
  end(calls: unknown[]) {
    if (this.open !== null) this.emit({ type: 'content_block_stop', index: this.open });
    this.open = null;
    let uses: ReturnType<typeof toolUses>;
    try {
      uses = toolUses(calls);
    } catch {
      // An invalid call makes the whole reply invalid: the call fails after this, with no tool
      // given to the child.
      return;
    }
    for (const use of uses) {
      const index = this.next++;
      this.emit({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: use.id, name: use.name, input: {} },
      });
      this.emit({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(use.input) },
      });
      this.emit({ type: 'content_block_stop', index });
    }
  }
}

/**
 * Reads a streamed reply to its end and returns the chat completion it makes. `onActivity` runs
 * at every chunk of bytes, comments and keep-alives included: the caller's idle limit is re-armed
 * there. A stream that ends with `[DONE]`, or that ends after a chunk named its finish reason, is
 * complete; any other end throws {@link NeonStreamCut} with the text that had arrived.
 */
export async function readChatStream(
  body: ReadableStream<Uint8Array> | null,
  options: {
    onActivity?: () => void;
    maxBytes?: number;
    /** The caller's idle limit: a read it ended is an `idle` cut, any other a `lost` one. */
    idle?: AbortSignal;
    /** The child's events of the reply as they can be known (see {@link Relay}). */
    relay?: (event: StreamEvent) => void;
  } = {},
): Promise<Record<string, unknown>> {
  const into: Assembled = {
    head: {},
    message: { role: 'assistant' },
    toolCalls: new Map(),
    nextCall: 0,
  };
  if (!body) throw new NeonStreamCut('lost', '');
  const maxBytes = options.maxBytes ?? NEON_STREAM_MAX_BYTES;
  const relay = options.relay ? new Relay(options.relay) : undefined;
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  let size = 0;
  let done = false;
  /** Handles one frame; true once `[DONE]` arrives. */
  const frame = (raw: string): boolean => {
    let event = 'message';
    const data: string[] = [];
    for (const line of raw.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length === 0) return false;
    const text = data.join('\n');
    if (event === 'error') throw new NeonStreamCut('error', partialOf(into), errorDetail(text));
    if (text.trim() === '[DONE]') return true;
    let chunk: unknown;
    try {
      chunk = JSON.parse(text);
    } catch {
      return false;
    }
    if (isRecord(chunk) && isRecord(chunk.error))
      throw new NeonStreamCut('error', partialOf(into), errorDetail(text));
    if (isRecord(chunk)) {
      absorb(into, chunk);
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
      const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : undefined;
      if (relay && delta) {
        // One of the two names, never both counted: a seller may send the same thought in each.
        const thought = [delta.reasoning_content, delta.reasoning].find(
          (part) => typeof part === 'string',
        );
        if (typeof thought === 'string') relay.thinking(thought);
        if (typeof delta.content === 'string') relay.text(delta.content);
        if (Array.isArray(delta.tool_calls))
          for (const piece of delta.tool_calls)
            if (isRecord(piece) && isRecord(piece.function))
              relay.tool(piece.function.name, piece.function.arguments);
      }
    }
    return false;
  };
  try {
    while (!done) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      options.onActivity?.();
      size += value.byteLength;
      if (size > maxBytes) throw new NeonStreamCut('too_large', partialOf(into));
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
      let cut: number;
      while (!done && (cut = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        done = frame(raw);
      }
    }
    if (!done && buffer.trim() !== '') done = frame(buffer);
  } catch (error) {
    if (error instanceof NeonStreamCut) throw error;
    // The idle limit ended the read, or the connection did.
    throw new NeonStreamCut(
      options.idle?.aborted ? 'idle' : 'lost',
      partialOf(into),
      error instanceof Error ? error.message : undefined,
    );
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  if (!done && into.finishReason === undefined) throw new NeonStreamCut('lost', partialOf(into));
  const message = { ...into.message };
  const calls = [...into.toolCalls].sort(([a], [b]) => a - b).map(([, call]) => call);
  // The relay gives a call with no id the one its reply then carries (see `toolUses`).
  relay?.end(calls);
  if (calls.length > 0) message.tool_calls = calls;
  return {
    ...into.head,
    object: 'chat.completion',
    choices: [{ index: 0, message, finish_reason: into.finishReason ?? null }],
    ...(into.usage !== undefined ? { usage: into.usage } : {}),
  };
}

/** The seller's words in an error frame, briefly. */
function errorDetail(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    const inner = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : parsed;
    if (isRecord(inner)) {
      const said = [inner.code, inner.type, inner.message].filter(
        (part): part is string => typeof part === 'string',
      );
      if (said.length > 0) return said.join(': ').slice(0, 200);
    }
  } catch {
    // Not JSON: the text itself.
  }
  return text.replace(/\s+/g, ' ').slice(0, 200);
}
