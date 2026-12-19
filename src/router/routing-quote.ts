import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { canonicalUsdcOnly } from '../lib/x402-pay';
import { LEGACY_ROUTING_QUOTE_ATOMIC } from './fee';

/**
 * THE ROUTING FEE A 402 QUOTES, read the same way by the payer, which pays it,
 * and by the router check in doctor and install, which reports it.
 *
 * THE PER-ANSWER QUOTE FIRST. The router quotes each answer its own fee and,
 * for CLIs released before that, also offers its fixed
 * {@link LEGACY_ROUTING_QUOTE_ATOMIC} beside it. This client pays the
 * per-answer quote whenever the 402 carries one, below the fixed quote too,
 * and the fixed quote only when it is the 402's only offer.
 */

/** The routing offers in a 402: `batch-settlement` in canonical USDC on
 *  Base, with an amount this client can read. */
export function routingOffers(
  version: number,
  requirements: PaymentRequirements[],
): PaymentRequirements[] {
  return canonicalUsdcOnly(version, requirements).filter(
    (r) => r.scheme === 'batch-settlement' && /^\d{1,30}$/.test(r.amount),
  );
}

/** Prefer the least expensive per-answer offer. Never fall back to a fixed
 * quote when the answer has a price outside the buyer's limits. */
export function chosenOffer(offers: PaymentRequirements[]): PaymentRequirements | undefined {
  const perAnswer = offers.filter((r) => BigInt(r.amount) !== LEGACY_ROUTING_QUOTE_ATOMIC);
  return perAnswer.length === 0
    ? offers[0]
    : perAnswer.reduce((a, b) => (BigInt(b.amount) < BigInt(a.amount) ? b : a));
}

/** Read the same canonical offers before unlocking and in the router probe. */
export function offersFromHeader(value: string | null | undefined): PaymentRequirements[] {
  if (!value) return [];
  try {
    const required = decodePaymentRequiredHeader(value);
    return routingOffers(required.x402Version, required.accepts);
  } catch {
    return [];
  }
}

export function quoteOf(header: (name: string) => string | null | undefined): bigint | null {
  const offer = chosenOffer(offersFromHeader(header('PAYMENT-REQUIRED')));
  return offer ? BigInt(offer.amount) : null;
}
