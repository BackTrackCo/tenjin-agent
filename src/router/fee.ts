import { join } from 'node:path';
import { atomicToUsd, formatUsdDisplay } from '../lib/money';
import { evaluateSpendPolicy, type PolicyReason, type SpendPolicy } from '../lib/policy';
import {
  DEPOSIT_DEFERRED,
  NO_PAYER,
  TOP_UP_UNAVAILABLE,
  TOPPING_UP,
  type DecisionRoute,
} from './decision';
import { agentFixFor, WALLET_REASONS } from './wallet-reasons';

/**
 * THE ROUTING FEE, WITHOUT ANYTHING THAT PAYS. Every routing call goes to the
 * paid route and pays the fee its 402 quotes over x402 `batch-settlement`, and
 * the stock SDK client in `eververb mcp` does all of it (`routing-payer.ts`).
 * Nothing else pays it: a call without that payer is skipped when the route
 * asks for it.
 *
 * The server quotes the answer. The caller's quote and the user's spending
 * limits bound what this client will sign.
 */

/** Share of expected provider spend used in estimates and consent text. */
export const ROUTING_FEE_PERCENT = 15n;
/** Separate limit for the model router, independent of paid tool routing. */
export const MODEL_ROUTING_FEE_CEILING_ATOMIC = 250_000n;
/**
 * THE ROUTER'S FIXED QUOTE ($0.003), which it still offers beside a per-answer
 * quote for the CLIs released before per-answer quotes. This client pays it
 * only when it is the 402's only routing offer (`routing-quote.ts`). An
 * estimate with no 402 in hand (doctor's funded-enough check, the fund line
 * under an empty wallet) sizes from it.
 */
export const LEGACY_ROUTING_QUOTE_ATOMIC = 3_000n;
/** A quote exceeded the approved fee or model job limit. */
export const FEE_ABOVE_CEILING = 'fee_above_ceiling';
/** The deposit hint ($0.05) when a 402 carries no `extra.minDeposit`: the
 *  production server's own, and the one doctor sizes from with no 402. */
export const CHANNEL_DEPOSIT_ATOMIC = 50_000n;
/** Buffer at most this much unless one voucher needs a larger deposit. */
export const ROUTING_DEPOSIT_TARGET_ATOMIC = 250_000n;
/** Keep this much USDC outside the routing channel for provider payments. */
export const ROUTING_WALLET_RESERVE_ATOMIC = 10_000n;
/** Buffered top-up for a wallet that cannot fit the normal SDK target. */
export const SMALL_CHANNEL_DEPOSIT_ATOMIC = 10_000n;
/** Below ten cents liquid, use the small deposit even when the buffer fits. */
export const SMALL_WALLET_THRESHOLD_ATOMIC = 100_000n;

/** A deposit must fit both automatic limits. The authorizer reserves it atomically. */
export function routingDepositRoom(policy: SpendPolicy, spent: bigint): bigint {
  if (policy.sessionBudgetAtomic === null) return policy.maxAutoSpendAtomic;
  const left = policy.sessionBudgetAtomic - spent;
  if (left <= 0n) return 0n;
  return left < policy.maxAutoSpendAtomic ? left : policy.maxAutoSpendAtomic;
}

/** Use the SDK target when it fits at ten cents or more; otherwise use the
 * small target, raised for a larger voucher deficit. Shrink to the balance
 * above the reserve; zero refuses less than the deficit. Null is doctor's estimate. */
export function routingDepositAtomic(o: {
  suggestedAtomic: bigint;
  neededAtomic: bigint;
  balanceAtomic: bigint | null;
  serviceAtomic?: bigint;
  perCallAtomic: bigint;
  maxAtomic: bigint;
}): bigint {
  const least = (a: bigint, b: bigint) => (b < a ? b : a);
  const buffer = least(o.suggestedAtomic, ROUTING_DEPOSIT_TARGET_ATOMIC);
  const desired = buffer < o.neededAtomic ? o.neededAtomic : buffer;
  const target = least(desired, least(o.perCallAtomic, o.maxAtomic));
  if (target < o.neededAtomic) return 0n;
  if (o.balanceAtomic === null) return target;
  const service = o.serviceAtomic ?? 0n;
  const reserve = service > ROUTING_WALLET_RESERVE_ATOMIC ? service : ROUTING_WALLET_RESERVE_ATOMIC;
  if (o.balanceAtomic >= SMALL_WALLET_THRESHOLD_ATOMIC && o.balanceAtomic >= target + reserve)
    return target;
  const smaller = least(
    target,
    o.neededAtomic > SMALL_CHANNEL_DEPOSIT_ATOMIC ? o.neededAtomic : SMALL_CHANNEL_DEPOSIT_ATOMIC,
  );
  const available = o.balanceAtomic - reserve;
  const amount = least(smaller, available);
  return amount > 0n && amount >= o.neededAtomic ? amount : 0n;
}

/**
 * The top-up every "add funds" hint names, in USD: the checkout's Apple
 * Pay and Google Pay minimum, which covers the routing deposit and a few
 * hundred lookups. `eververb fund` sends it to the checkout as a preset.
 */
export const SUGGESTED_FUND_USD = '5';
/** The funding line a new wallet is told, after `eververb wallet create`. */
export const FUNDING_LINE = `Add funds with \`eververb fund ${SUGGESTED_FUND_USD}\`, or send USDC from a crypto wallet with \`eververb fund --usdc\`.`;
/** The funding line under a balance of exactly $0, in `eververb balance` and `eververb status`. */
export const FUND_COMMAND_LINE = 'Add funds with `eververb fund`, or ask your agent.';

/** The most a fund link's `need` may name as its price (the link route's bound). */
const NEED_PRICE_MAX_ATOMIC = 100_000_000n;
/** A `--for` label: the link route takes 1 to 60 characters. */
const NEED_LABEL_MAX = 60;

/**
 * THE COMMAND THAT OPENS CHECKOUT FOR ONE WAITING CALL: `eververb fund 5 --for
 * "X post read" --price 0.006`, so the checkout page says what the money is
 * for. The amount is the suggested top-up, or the price in whole dollars when
 * that is more. The label keeps only characters that are inert inside double
 * quotes in any shell.
 */
export function fundForCommand(label: string, priceAtomic: bigint): string {
  const wholePrice = (priceAtomic + 999_999n) / 1_000_000n;
  const amount =
    wholePrice > BigInt(SUGGESTED_FUND_USD) ? wholePrice.toString() : SUGGESTED_FUND_USD;
  const safe = [
    ...label
      .replace(/[^\p{L}\p{N} .,:'()/+&-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, NEED_LABEL_MAX)
    .join('')
    .trim();
  const named =
    safe.length > 0 && priceAtomic > 0n && priceAtomic <= NEED_PRICE_MAX_ATOMIC
      ? ` --for "${safe}" --price ${atomicToUsd(priceAtomic.toString())}`
      : '';
  return `eververb fund ${amount}${named}`;
}

/**
 * A PAID CALL REFUSED FOR LOW FUNDS, said with what the money is for: "This X
 * post read costs $0.006, more than your EverVerb balance. Ask the person once
 * to add funds; on yes, run `eververb fund 5 --for "X post read" --price
 * 0.006`." That command opens checkout with the call named on the page. A
 * service with no display label is named by its provider ("A call to
 * BlockRun costs …").
 */
export function shortOfFunds(o: {
  label?: string | undefined;
  provider: string;
  priceAtomic: bigint;
}): string {
  const subject = o.label !== undefined ? `This ${o.label}` : `A call to ${o.provider}`;
  return `${subject} costs $${usd(o.priceAtomic)}, more than your EverVerb balance. Ask the person once to add funds; on yes, run \`${fundForCommand(o.label ?? o.provider, o.priceAtomic)}\`.`;
}
/** The spend ledger key a deposit's exposure is recorded under, before its id. */
export const ROUTING_DEPOSIT_KEY = 'routing-deposit:';

/** A spend refusal, as the reason the call was not paid. */
const REFUSED: Partial<Record<PolicyReason, string>> = {
  not_allowlisted: 'not_allowlisted',
  session_budget_exceeded: 'budget_reached',
  above_auto_spend: 'limit_below_deposit',
};

/** The reason a spend refusal leaves a routing call unpaid. */
export function refusedWhy(reason: PolicyReason): string {
  return REFUSED[reason] ?? reason;
}

/**
 * THE DEPOSIT IS THE SPEND. It meets the whole policy once, the day's budget
 * included, when the SDK's `depositStrategy` reserves it. Each fee paid from
 * it then gets only the per-payment checks, at the amount quoted: the per-call
 * limit, the creator allowlist (the router's host) and an explicit zero daily
 * limit. It is never refused for the day's running total, which the deposit
 * already consumed. Null when those checks allow the fee.
 */
export function feeRefusal(
  policy: SpendPolicy,
  host: string,
  feeAtomic: bigint,
  /** A person said yes to a quote that holds this fee (an operation run's). */
  approved = false,
): string | null {
  // AN APPROVED FEE passes the automatic limits, as every approved quote's
  // payment does (`spend-plan.ts`). The allowlist still binds it.
  if (approved) {
    const manual = evaluateSpendPolicy(policy, {
      mode: 'manual',
      amountAtomic: feeAtomic,
      creator: host,
      sessionSpentAtomic: 0n,
    });
    return manual.decision === 'deny' ? refusedWhy(manual.reason) : null;
  }
  const evaluation = evaluateSpendPolicy(
    { ...policy, sessionBudgetAtomic: policy.sessionBudgetAtomic === 0n ? 0n : null },
    { mode: 'automatic', amountAtomic: feeAtomic, creator: host, sessionSpentAtomic: 0n },
  );
  return evaluation.decision === 'allow' ? null : refusedWhy(evaluation.reason);
}

/** The payer's route for a call to the router at `baseUrl`, narrowed to pay
 *  no fee above `limitAtomic` when it is given (a task run's fee). `approved`:
 *  that fee is in a quote a person said yes to, so it passes the automatic
 *  limits. `serviceAtomic` is the total that must remain for the run's services. */
export type RouteFor = (
  baseUrl: string,
  limitAtomic?: bigint,
  approved?: boolean,
  serviceAtomic?: bigint,
) => DecisionRoute;

/**
 * WHY A CALL WAS NOT PAID, for the user: the reason and the fix, keyed by the
 * payer's skip reason (or `no_payer`, when the route asked for the fee and
 * nothing could pay it). Null for a reason that is no fault and needs no
 * fix: another session's call on the channel, or a call queued past its own
 * budget, or a payment still out when the call's
 * budget ran out (it finishes in the background), or an unlock that did not
 * finish inside the call's budget (it keeps running, and the next call gets
 * its answer), or a balance read before a deposit that failed or ran out of
 * time (nothing was signed or sent), or a deposit the background top-up has
 * not made yet.
 *
 * THE WALLET'S OWN REASONS ARE `WALLET_REASONS`, spread in rather than written
 * twice, so a notice names the same cause in the same words as doctor. They
 * carry the PERSON `fix`, never `agentFix`: this sentence goes in the hook's
 * `systemMessage`, which the harness shows the person (B1, decision 15), and a
 * fix that names `eververb wallet repair` says it asks in their own terminal.
 */
const WALLET_UNPAID: Record<string, { reason: string; fix: string }> = Object.fromEntries(
  Object.entries(WALLET_REASONS).map(([key, { reason, fix }]) => [key, { reason, fix }]),
);
const UNPAID: Record<string, { reason: string; fix: string }> = {
  wallet_low: {
    // The least a wallet routes with ({@link routingDepositAtomic}): the
    // reserve kept for provider payments plus a deposit of one fixed quote,
    // $0.013. A dearer answer needs more, so the line says "at least".
    reason: `the wallet holds less than EverVerb needs to set aside for routing (at least $${usd(ROUTING_WALLET_RESERVE_ATOMIC + LEGACY_ROUTING_QUOTE_ATOMIC)})`,
    fix: `Add funds with \`eververb fund ${SUGGESTED_FUND_USD}\`.`,
  },
  ...WALLET_UNPAID,
  // A SPEND LIMIT IS NEVER A FUNDING PROBLEM: adding money cannot help, so
  // these never point at checkout. They say the balance is not the cause and
  // name the setting that is.
  limit_below_deposit: {
    reason: 'the per-call spend limit cannot cover the routing fee or its deposit',
    fix: 'Your balance is fine; this is the per-call limit. Choose an amount that covers the routing fee or its deposit with `eververb config set maxAutoSpend <usd>`.',
  },
  budget_reached: {
    reason: "today's spend limit is used up",
    fix: 'Your balance is fine, and adding funds would not help. The limit frees up as the 24 hours pass, or raise it with `eververb config set sessionBudget <usd>`.',
  },
  not_allowlisted: {
    reason: 'allowlistCreators does not include the router',
    fix: 'Run `eververb doctor`.',
  },
  payment_failed: {
    reason: 'the routing payment failed',
    fix: 'Run `eververb doctor`.',
  },
  [FEE_ABOVE_CEILING]: {
    reason: 'the router asks more per call than this install agreed to pay',
    fix: 'Your usual tools still work.',
  },
  [NO_PAYER]: {
    reason: 'the router charges it, and this session cannot pay it',
    fix: 'Run `eververb doctor`.',
  },
};
const NO_FAULT = new Set([
  'channel_busy',
  'busy',
  'no_call',
  'deadline_after_payment_sent',
  'unlock_timeout',
  'balance_unreadable',
  TOPPING_UP,
  DEPOSIT_DEFERRED,
  TOP_UP_UNAVAILABLE,
]);

/** The reason and fix for an unpaid call, or null when it needs no word. */
export function unpaid(why: string): { reason: string; fix: string } | null {
  if (NO_FAULT.has(why)) return null;
  return UNPAID[why] ?? UNPAID['payment_failed']!;
}

/**
 * The deposit notice, on the next hook after a background top-up or on the
 * routing call that carried it. Each fee is the router's own quote, and the
 * deposit counts toward spend limits once, when it is sent ({@link feeRefusal}).
 */
export function depositSentence(amountAtomic: bigint): string {
  return `EverVerb set aside $${usd(amountAtomic)} for routing. It counts toward your spend limits.`;
}

/**
 * What a call the wallet could not fund says. Routing has not stopped: an
 * answer that needs no payment can still come, so the line says only that
 * this answer went unpaid, and opens no checkout (explicit balance, payment
 * and doctor results keep `unpaid().fix`).
 */
export const WALLET_LOW_SENTENCE =
  'Your balance was too low for this routing fee. Free routing still works.';

/**
 * The one line the user sees, once per session and reason, when a call was not
 * paid. Its reader picks the fix (B1): the person's by default; for the model
 * (the `request` tool's text) a wallet unlock reason's `agentFix`, which asks
 * the person to act and never for the passphrase, and any other reason's own.
 * A quote above the ceiling names the price quoted, when the payer read one.
 */
/**
 * A spend limit, as the person reads it in chat: their agent raises it, so they
 * never get a command they did not type. The agent reader keeps the command.
 */
const PERSON_FIX: Partial<Record<string, string>> = {
  limit_below_deposit:
    'Your balance is fine; this is the per-call limit. Ask your agent to raise it.',
  budget_reached:
    'Your balance is fine, and adding funds would not help. The limit frees up as the 24 hours pass, or ask your agent to raise it.',
};

export function unpaidSentence(
  why: string,
  reader: 'person' | 'agent' = 'person',
  quotedAtomic?: bigint,
): string | null {
  const u = unpaid(why);
  if (u === null) return null;
  if (why === 'wallet_low') return WALLET_LOW_SENTENCE;
  const fix = reader === 'agent' ? agentFixFor(why, u.fix) : (PERSON_FIX[why] ?? u.fix);
  const reason =
    why === FEE_ABOVE_CEILING && quotedAtomic !== undefined
      ? `the router quoted $${usd(quotedAtomic)} a call, more than this install agreed to pay`
      : u.reason;
  return `EverVerb could not pay the routing fee (${reason}). Free routing still works. ${fix}`;
}

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

/** One wallet's folder: the SDK's file storage for its routing channel
 *  (`client/<channelId>.json`). */
export function payerDir(dataDir: string, payer: string): string {
  const name = payer.toLowerCase();
  if (!ADDRESS_RE.test(name)) throw new Error(`not a wallet address: ${payer}`);
  return join(dataDir, 'router', 'fee', name);
}

/** Atomic USDC as dollars with at least two decimals, never a float. */
export function usd(atomic: bigint): string {
  return formatUsdDisplay(atomic.toString());
}
