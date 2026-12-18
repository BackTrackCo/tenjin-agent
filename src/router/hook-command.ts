import { eververbRoutes, movedHookResponse } from '../bridge/eververb-moved';
import {
  runAnswerHook,
  runAskHook,
  runDelegationHook,
  runNativeHook,
  runPromptHook,
  runShortfallHook,
  type HookDeps,
} from './hooks';
import type { HookKind } from './hook-tool';
import { noticeFor, settleCurrent } from './notice-markers';
import { WALLET_UNLOCKED } from './wallet-reasons';

/** A session id as the hook schemas take one: a string of 1 to 200 characters. */
function sessionIdOf(event: unknown): string | null {
  if (event === null || typeof event !== 'object') return null;
  const id = (event as { session_id?: unknown }).session_id;
  return typeof id === 'string' && id.length > 0 && id.length <= 200 ? id : null;
}

/**
 * ONE HOOK EVENT, by kind, to its handler; the harness's answer or null. The
 * `hook` tool of `eververb mcp` runs it for each routing leg.
 *
 * THE ROUTER'S WALLET NEWS (B2, decision 14). Inside `eververb mcp`,
 * {@link HookDeps.walletNews} hands this leg the one-time wallet lines
 * ("EverVerb wallet unlocked.", a still-locked line, a wrong-variable warning),
 * and only for an event carrying a session id: that call is what marks the
 * router as serving a session, and a leg without one must not. The lines ride in `systemMessage` beside the
 * leg's own notices, and are acknowledged only once the response carrying them
 * is built: a leg that throws releases them instead of acking, so the next
 * leg offers them again rather than losing them. A leg running at the same
 * time is never handed lines another leg holds.
 */
export async function runHookKind(
  kind: HookKind,
  event: unknown,
  hookDeps: HookDeps,
): Promise<unknown | null> {
  // MOVED TO EVERVERB (src/bridge): a session open when this host moved, or
  // while it moves, routes nothing more. The Codex leg's server is Codex's.
  if (eververbRoutes(hookDeps.dataDir, hookDeps.harness ?? 'claude')) {
    return movedHookResponse(hookDeps.dataDir, event);
  }
  const notices = new Set<string>();
  const deps: HookDeps = { ...hookDeps, notice: (line) => notices.add(line) };
  const sessionId = sessionIdOf(event);
  const news =
    sessionId !== null && hookDeps.walletNews !== undefined
      ? await hookDeps.walletNews(sessionId).catch(() => null)
      : null;
  for (const line of news?.lines ?? []) notices.add(line);
  let response: unknown | null;
  try {
    if (sessionId !== null && news?.lines.includes(WALLET_UNLOCKED) === true) {
      // Said here already: a paid call later in this session must not say it
      // again, and a relapse must be told again.
      await settleCurrent(hookDeps.dataDir, sessionId, hookDeps.now?.() ?? Date.now()).catch(
        () => undefined,
      );
    }
    if (sessionId !== null && news?.told !== undefined) {
      // The still-locked line is this session's notice for that reason: the
      // fee notice on this leg (or a later one) must not repeat it.
      await noticeFor(hookDeps.dataDir, sessionId, news.told, hookDeps.now?.() ?? Date.now()).catch(
        () => undefined,
      );
    }
    const outcome =
      kind === 'prompt'
        ? await runPromptHook(event, deps)
        : kind === 'native'
          ? await runNativeHook(event, deps)
          : kind === 'shortfall'
            ? await runShortfallHook(event, deps)
            : kind === 'ask'
              ? await runAskHook(event, deps)
              : kind === 'answer'
                ? await runAnswerHook(event, deps)
                : await runDelegationHook(event, deps);
    response = withNotices(outcome.response, notices);
  } catch (err) {
    // No answer carries the lines: the next leg is offered them again.
    news?.release();
    throw err;
  }
  if (news !== null) await news.ack().catch(() => undefined);
  return response;
}

/** The handler's answer with this leg's notices in `systemMessage`, which the
 *  harness shows to the user whatever the event; the answer alone when none. */
function withNotices(response: unknown, notices: Set<string>): unknown | null {
  if (notices.size === 0) return response;
  const systemMessage = [...notices].join('\n');
  return response === null || typeof response !== 'object'
    ? { systemMessage }
    : { ...response, systemMessage };
}
