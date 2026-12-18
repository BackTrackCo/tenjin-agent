import { z } from 'zod';
import { toMoney } from '../lib/money';
import { policyFix } from '../lib/spend-gate';
import type { PlanAdmission, PlannedPayment } from '../lib/spend-plan';
import { createQuote, type Quote } from '../lib/spend-quotes';
import { resolveWalletProvider, type WalletProvider } from '../lib/wallet';
import type { SpecOutcome } from './decision';
import { KeptChoicesSchema, KeptSpecSchema, type KeptChoices, type KeptSpec } from './specs';
import { SettingsHashSchema } from './settings-wire';
import type { FailExtras, FailStatus, ProviderCall, RequestToolDeps } from './tool';

/**
 * A CALL'S SPEND PLAN, AS THE AGENT AND THE USER HEAR IT. Every request-tool
 * call that pays plans its payments first (`lib/spend-plan.ts`): a single
 * offer is a plan of one at its live price, a count is N takes at the price
 * one take is quoted, and a choice set is each option at its own quote. This
 * file says what such a plan buys, keeps one over the automatic limits as a
 * quote with exactly what it runs where the host offers `approve`, and words
 * the stop: the sentence the agent repeats, and, with a quote, the one call
 * that asks the user.
 *
 * Imported by `tool.ts` and `choices.ts` alone, so it stays in the request
 * tool's chunk.
 */

/** What a quote runs when the user says yes: a spec's call, a count's takes,
 *  a choice set's options, or a server-built call. Nothing about it changes
 *  after the quote: the agent cannot send a different input to approve. */
export type QuotedCall =
  | { kind: 'spec'; id: string; spec: KeptSpec; input: Record<string, unknown> }
  | {
      kind: 'count';
      id: string;
      spec: KeptSpec;
      input: Record<string, unknown>;
      count: number;
    }
  | {
      kind: 'choices';
      id: string;
      kept: KeptChoices;
      /** Each option's spec, in the set's order. */
      specs: KeptSpec[];
      /** The options the quote runs: those its seller quoted. */
      keys: string[];
      input: Record<string, unknown>;
    }
  | { kind: 'call'; call: ProviderCall }
  /** A routed operation's run: the EverVerb fee and the provider's allowed maximum,
   *  quoted together before either is paid. Nothing was sent to the router. */
  | {
      kind: 'operation';
      operation: string;
      label: string;
      input: Record<string, unknown>;
      offer?: string;
      /** The compare key a person picked: what is approved is what runs. */
      choice?: string;
      /** The open-Bazaar row this run is for, which has no operation read. */
      listing?: { operation: string; label: string; does: string; price: string; offer?: string };
    }
  /** A set of runs: every option of a compare group, or takes of one operation,
   *  quoted together (the fees' sum and each provider's maximum). */
  | {
      kind: 'operation_set';
      operation: string;
      label: string;
      input: Record<string, unknown>;
      offer?: string;
      count?: number;
      options?: { key: string; operation: string }[];
    }
  /** A second attempt at the provider under a run already paid for, which a
   *  person said yes to after the first attempt's reply was lost. */
  | {
      kind: 'operation_retry';
      run: string;
      operation: string;
      label: string;
      input: Record<string, unknown>;
    };

const Input = z.record(z.string(), z.unknown());
const Digits = z.string().regex(/^\d+$/);

const QuotedCallSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('spec'),
    id: z.string().min(1),
    spec: KeptSpecSchema,
    input: Input,
  }),
  z.strictObject({
    kind: z.literal('count'),
    id: z.string().min(1),
    spec: KeptSpecSchema,
    input: Input,
    count: z.number().int().min(2).max(5),
  }),
  z.strictObject({
    kind: z.literal('choices'),
    id: z.string().min(1),
    kept: KeptChoicesSchema,
    specs: z.array(KeptSpecSchema).min(2).max(4),
    keys: z.array(z.string().min(1).max(64)).min(1).max(4),
    input: Input,
  }),
  z.strictObject({
    kind: z.literal('operation'),
    operation: z.string().min(1).max(200),
    label: z.string().min(1).max(120),
    input: Input,
    offer: z.string().min(1).max(64).optional(),
    choice: z.string().min(1).max(32).optional(),
    listing: z
      .strictObject({
        operation: z.string().min(1).max(200),
        label: z.string().min(1).max(120),
        does: z.string().min(1).max(500),
        price: z.string().min(1).max(32),
        offer: z.string().min(1).max(64).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('operation_set'),
    operation: z.string().min(1).max(200),
    label: z.string().min(1).max(120),
    input: Input,
    offer: z.string().min(1).max(64).optional(),
    count: z.number().int().min(2).max(5).optional(),
    options: z
      .array(
        z.strictObject({ key: z.string().min(1).max(32), operation: z.string().min(1).max(200) }),
      )
      .min(2)
      .max(4)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('operation_retry'),
    run: z.string().min(8).max(64),
    operation: z.string().min(1).max(200),
    label: z.string().min(1).max(120),
    input: Input,
  }),
  z.strictObject({
    kind: z.literal('call'),
    call: z.strictObject({
      capabilityId: z.string().min(1).max(200),
      provider: z.string().min(1).max(120),
      label: z.string().max(200).optional(),
      media: z.boolean(),
      request: z.strictObject({
        url: z.string().min(1).max(16_384),
        method: z.string().min(1).max(8),
        headers: z.record(z.string(), z.string()),
        body: z.string().optional(),
      }),
      terms: z.strictObject({
        source: z.string().optional(),
        maxAmountAtomic: Digits,
        payTo: z.string().optional(),
        network: z.string().optional(),
        asset: z.string().optional(),
      }),
      requestKey: z.string().min(1).max(1_024),
      resultSchema: z.record(z.string(), z.unknown()).optional(),
      parameters: z.unknown(),
      sent: z.string().max(16_384),
      note: z.string().max(2_000).optional(),
      settingsHash: SettingsHashSchema.optional(),
      via: z.literal('swap').optional(),
    }),
  }),
]);

/** The call a kept quote runs, or null when its file does not hold one. */
export function quotedCall(quote: Quote): QuotedCall | null {
  const parsed = QuotedCallSchema.safeParse(quote.call);
  return parsed.success ? (parsed.data as QuotedCall) : null;
}

const usd = (atomic: bigint): string => `$${toMoney(atomic.toString()).usd}`;

/** What a plan buys, and the one sentence that says it with its cost. */
export interface PlanWords {
  what: string;
  sentence: string;
}

export function oneCall(provider: string, amountAtomic: bigint): PlanWords {
  return {
    what: `one call to ${provider}`,
    sentence: `One call to ${provider} costs ${usd(amountAtomic)}.`,
  };
}

export function takesOf(provider: string, amounts: readonly bigint[]): PlanWords {
  const what = `${amounts.length} takes of ${provider}`;
  const total = amounts.reduce((sum, amount) => sum + amount, 0n);
  const each = amounts.every((amount) => amount === amounts[0])
    ? `${usd(amounts[0] ?? 0n)} each`
    : amounts.map(usd).join(' + ');
  return { what, sentence: `${what} cost ${usd(total)} in total (${each}).` };
}

export function choicesOf(labels: readonly string[], amounts: readonly bigint[]): PlanWords {
  const what = `${labels.length} choices (${labels.join(', ')})`;
  const total = amounts.reduce((sum, amount) => sum + amount, 0n);
  return {
    what,
    sentence: `${what} cost ${usd(total)} in total (${amounts.map(usd).join(' + ')}).`,
  };
}

/** Why a plan over the limits is asked about rather than paid. */
function whyAsked(over: Extract<PlanAdmission, { over: unknown }>['over']): string {
  return over.reason === 'session_budget_exceeded'
    ? `That is more than today's automatic budget has left (${usd(over.budgetLeftAtomic ?? 0n)})`
    : `That is over the ${usd(over.maxAutoSpendAtomic)} this machine pays for one call without asking`;
}

/** The one call that puts a quote to the user, with what they are shown. */
export function approveCall(quote: Quote): string {
  return `approve({quote: ${JSON.stringify(quote.id)}, total: ${JSON.stringify(usd(BigInt(quote.totalAtomic)))}, what: ${JSON.stringify(quote.what)}})`;
}

/** The step a quote's result names: the approve call, and nothing else. */
export function approveStep(quote: Quote): string {
  return `Call ${approveCall(quote)}: it asks the user and runs only on their yes. Do not suggest changing a setting.`;
}

/** A quote as the agent is handed it. */
export function quoteView(quote: Quote): Record<string, unknown> {
  return {
    id: quote.id,
    what: quote.what,
    total: usd(BigInt(quote.totalAtomic)),
    expiresAt: quote.expiresAt,
  };
}

/** How a plan that was not admitted ends the call: nothing paid. */
export interface PlanStop {
  status: Extract<FailStatus, 'needs_approval' | 'failed'>;
  reason: string;
  extras: FailExtras;
  /** What the server is told: an approval is not a refusal of the offer. */
  outcome: Omit<SpecOutcome, 'id' | 'ms'>;
}

/**
 * WHY A PLAN DID NOT RUN, AND WHAT FOLLOWS. Over the automatic limits it is
 * kept as a quote, and the answer is the sentence and the approve call. A
 * payee outside `allowlistCreators` is the user's own hard rule, which no
 * approval clears. `alternative` is the smaller call the agent may make instead.
 * A host that does not offer `approve` keeps no quote: nobody could run it.
 */
export async function planStop(
  admission: Exclude<PlanAdmission, { admitted: unknown }>,
  plan: PlanWords & { payments: readonly PlannedPayment[]; call: QuotedCall },
  deps: Pick<RequestToolDeps, 'ctx' | 'now' | 'approves'>,
  alternative?: string,
): Promise<PlanStop> {
  const or = alternative !== undefined ? `, or ${alternative}` : '';
  if ('refused' in admission) {
    return {
      status: 'needs_approval',
      reason: `${plan.sentence} ${admission.refused.message} ${policyFix('not_allowlisted', 'this host')}`,
      extras: { nextStep: `Tell the user${or}; nothing was paid.` },
      outcome: { status: 'needs_approval' },
    };
  }
  const why = whyAsked(admission.over);
  if (deps.approves !== true) {
    return {
      status: 'needs_approval',
      reason: `${plan.sentence} ${why}, so nothing was paid.`,
      extras: { nextStep: `Tell the user what it would cost${or}; nothing was paid.` },
      outcome: { status: 'needs_approval' },
    };
  }
  try {
    const quote = await createQuote(
      deps.ctx.dataDir,
      { what: plan.what, sentence: plan.sentence, payments: plan.payments, call: plan.call },
      deps.now,
    );
    return {
      status: 'needs_approval',
      reason: `${plan.sentence} ${why}, so nothing was paid.`,
      extras: { quote: quoteView(quote), nextStep: approveStep(quote) },
      outcome: { status: 'needs_approval' },
    };
  } catch (err) {
    return {
      status: 'needs_approval',
      reason: `${plan.sentence} ${why}, and this machine could not keep a quote for it (${err instanceof Error ? err.message : String(err)}), so nothing was paid.`,
      extras: { nextStep: `Tell the user it needs their approval${or}; nothing was paid.` },
      outcome: { status: 'needs_approval' },
    };
  }
}

/** The wallet a call pays from, as `runPay` resolves it: the pre-warmed
 *  provider, the test seam's, or this machine's own. */
export function paymentProvider(deps: RequestToolDeps): WalletProvider {
  return deps.provider ?? deps.payDeps?.provider ?? resolveWalletProvider(deps.ctx);
}

/** The settings hash each offer a quote runs was decided under, for the
 *  check before every call: one per spec, or the server-built call's own. */
export function quotedHashes(call: QuotedCall): (string | undefined)[] {
  switch (call.kind) {
    case 'spec':
    case 'count':
      return [call.spec.settingsHash];
    case 'choices':
      return call.specs.map((spec) => spec.settingsHash);
    case 'call':
      return [call.call.settingsHash];
    // A run's rules are checked against the answer it is served.
    case 'operation':
    case 'operation_set':
    case 'operation_retry':
      return [];
  }
}
