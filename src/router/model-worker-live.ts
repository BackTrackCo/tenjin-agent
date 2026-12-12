import { deltaBytes, LIVE_THINKING_EVENT, LIVE_TOOL_EVENT, type StreamEvent } from './model-stream';
import {
  LIVE_TEXT_BYTES,
  type ModelWorkerLive,
  type ModelWorkerLiveUpdate,
} from './model-worker-activity';

/** The fewest milliseconds between two updates of one reply's live row: two a second at most. */
export const LIVE_UPDATE_MS = 500;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * THE LIVE ROW OF ONE STREAMED REPLY, from the events the bridge gives the worker: the provider's
 * own (DeepSeek), or the ones the bridge makes of the seller's chunks (Neon, with its reasoning
 * and the tool calls it writes as display events). Claude Code hands its own messages on only as
 * each block ends, so without this a long block shows nothing until it is whole.
 *
 * It reports what the model does now (thinking, writing text, writing a tool call's input), the
 * end of the text it writes, and the reply's output so far (the seller's count once one comes,
 * else 4 bytes a token), at most once every {@link LIVE_UPDATE_MS} and once more at the end, the
 * latest state winning. The text is masked as a finished row is (`redact`), and its last `hold`
 * characters wait for the next event or the block's end: a masked value still arriving is never
 * shown in part. Its start goes the same way once the text kept is cut.
 *
 * DISPLAY ONLY. It is told each event after the worker has it, and nothing it does reaches the
 * worker, the call or its payment: an error skips the update and is logged once.
 */
export class LiveReply {
  private message: string | undefined;
  private input: number | undefined;
  private bytes = 0;
  /** Tool-call bytes counted from display events, which the whole call's input then repeats. */
  private toolBytes = 0;
  private counted: number | undefined;
  private block:
    { state: ModelWorkerLive['state']; name?: string; text: string; cut: boolean } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private last = -Infinity;
  private dirty = false;
  private reported = false;
  private ended = false;
  private warned = false;
  private hold: number;

  constructor(
    private readonly options: {
      report: (update: ModelWorkerLiveUpdate) => void;
      /** The masking a finished row has. */
      redact: (text: string) => string;
      /** The longest text the masking replaces, in characters. */
      hold: () => number;
      warn?: (line: string) => void;
      now?: () => number;
    },
  ) {
    this.hold = this.safeHold();
  }

  see(event: StreamEvent): void {
    if (this.ended) return;
    try {
      if (this.absorb(event)) this.schedule();
    } catch (error) {
      this.failed(error);
    }
  }

  /** The request ended: its reply's row ends now, with its last count. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.reported && !this.dirty) return;
    this.block = undefined;
    this.send();
  }

  /** True when the event changed what the row shows. */
  private absorb(event: StreamEvent): boolean {
    switch (event.type) {
      case 'message_start': {
        const message = object(event.message);
        if (typeof message?.id === 'string' && message.id.length <= 200) this.message = message.id;
        const usage = object(message?.usage);
        if (usage) {
          let input = 0;
          for (const key of [
            'input_tokens',
            'cache_creation_input_tokens',
            'cache_read_input_tokens',
          ])
            input += count(usage[key]) ?? 0;
          this.input = input;
        }
        return true;
      }
      case 'content_block_start': {
        const block = object(event.content_block);
        const type = block?.type;
        if (type === 'text')
          this.block = {
            state: 'writing',
            text: typeof block?.text === 'string' ? block.text : '',
            cut: false,
          };
        else if (type === 'thinking' || type === 'redacted_thinking')
          this.block = { state: 'thinking', text: '', cut: false };
        else if (type === 'tool_use' || type === 'server_tool_use')
          this.block = {
            state: 'tool',
            ...(typeof block?.name === 'string' ? { name: block.name } : {}),
            text: '',
            cut: false,
          };
        else this.block = undefined;
        return true;
      }
      case 'content_block_delta': {
        const delta = object(event.delta);
        const bytes = deltaBytes(event);
        // A Neon tool call reaches the worker whole at the reply's end: what its pieces counted
        // already is not counted twice.
        const repeated = delta?.type === 'input_json_delta' ? Math.min(bytes, this.toolBytes) : 0;
        this.toolBytes -= repeated;
        this.bytes += bytes - repeated;
        const block = this.block;
        if (
          block?.state === 'writing' &&
          delta?.type === 'text_delta' &&
          typeof delta.text === 'string'
        ) {
          block.text += delta.text;
          // Enough to show the end whole once both holds are taken off it.
          const keep = 2 * this.hold + 4 * LIVE_TEXT_BYTES;
          if (block.text.length > keep) {
            block.text = block.text.slice(-keep);
            block.cut = true;
          }
        }
        return true;
      }
      case LIVE_THINKING_EVENT: {
        this.bytes += count(event.bytes) ?? 0;
        if (!this.block) this.block = { state: 'thinking', text: '', cut: false };
        return true;
      }
      case LIVE_TOOL_EVENT: {
        const bytes = count(event.bytes) ?? 0;
        this.bytes += bytes;
        this.toolBytes += bytes;
        // The model writes a tool call: any text before it is done, though its block stays open
        // to the worker until the reply ends.
        const name = typeof event.name === 'string' && event.name !== '' ? event.name : undefined;
        if (name !== undefined) this.block = { state: 'tool', name, text: '', cut: false };
        else if (this.block?.state !== 'tool') this.block = { state: 'tool', text: '', cut: false };
        return true;
      }
      case 'content_block_stop':
      case 'message_stop':
        this.block = undefined;
        return true;
      case 'message_delta': {
        const output = count(object(event.usage)?.output_tokens);
        if (output !== undefined) this.counted = output;
        return true;
      }
      default:
        return false;
    }
  }

  private schedule(): void {
    this.dirty = true;
    if (this.timer) return;
    const now = this.options.now ?? Date.now;
    const wait = this.last + LIVE_UPDATE_MS - now();
    if (wait <= 0) {
      this.send();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.ended && this.dirty) this.send();
    }, wait);
    this.timer.unref?.();
  }

  private send(): void {
    try {
      this.dirty = false;
      this.last = (this.options.now ?? Date.now)();
      this.hold = this.safeHold();
      const live = this.shown();
      this.reported = true;
      this.options.report({
        ...(this.message !== undefined ? { message: this.message } : {}),
        ...(this.input !== undefined ? { input: this.input } : {}),
        output: this.counted ?? Math.ceil(this.bytes / 4),
        ...(live ? { live } : {}),
      });
    } catch (error) {
      this.failed(error);
    }
  }

  private shown(): ModelWorkerLive | undefined {
    const block = this.block;
    if (!block) return undefined;
    if (block.state !== 'writing')
      return { state: block.state, ...(block.name ? { name: block.name } : {}) };
    const masked = this.options.redact(block.text);
    const end = Math.max(0, masked.length - this.hold);
    const from = Math.max(block.cut ? this.hold : 0, end - 4 * LIVE_TEXT_BYTES);
    const text = from < end ? masked.slice(from, end) : '';
    return { state: 'writing', ...(text ? { text } : {}) };
  }

  private safeHold(): number {
    try {
      const hold = this.options.hold();
      return Number.isSafeInteger(hold) && hold >= 0 ? hold : 4 * LIVE_TEXT_BYTES;
    } catch {
      return 4 * LIVE_TEXT_BYTES;
    }
  }

  private failed(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    try {
      (this.options.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
        `Tenjin worker: the live row skipped an update (${error instanceof Error ? error.name : 'error'})`,
      );
    } catch {
      // Display only.
    }
  }
}
