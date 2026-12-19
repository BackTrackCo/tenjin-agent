import { describe, expect, it } from 'vitest';
import { BatchSettlementEvmScheme } from '@x402/evm/batch-settlement/server';
import { KEYCHAIN_LOCKED_FIX, REPAIR_CLAUSE } from '../lib/wallet-unlock';
import {
  CHANNEL_DEPOSIT_ATOMIC,
  depositSentence,
  routingDepositAtomic,
  unpaid,
  unpaidSentence,
} from './fee';
import { FakeRouter } from './fee-test-utils';
import { WALLET_REASONS } from './wallet-reasons';

/** Every key the routing payer can skip with, and a call with no payer's. */
const ALL_KEYS = [
  ...Object.keys(WALLET_REASONS),
  'wallet_low',
  'limit_below_deposit',
  'budget_reached',
  'not_allowlisted',
  'payment_failed',
  'no_payer',
  'fee_above_ceiling',
];

describe('routingDepositAtomic', () => {
  const size = (o: {
    suggested?: bigint;
    needed?: bigint;
    balance?: bigint | null;
    perCall?: bigint;
  }) =>
    routingDepositAtomic({
      suggestedAtomic: o.suggested ?? 50_000n,
      neededAtomic: o.needed ?? 600n,
      balanceAtomic: o.balance === undefined ? 1_000_000n : o.balance,
      perCallAtomic: o.perCall ?? 250_000n,
      maxAtomic: 5_000_000n,
    });
  it.each<[string, Parameters<typeof size>[0], bigint]>([
    ['a funded wallet keeps the SDK buffer', {}, 50_000n],
    ['ten cents uses the normal buffer', { balance: 100_000n }, 50_000n],
    ['one unit below ten cents uses one cent', { balance: 99_999n }, 10_000n],
    [
      'six cents still uses one cent even though the normal buffer fits',
      { balance: 60_000n },
      10_000n,
    ],
    ['the exact small boundary preserves one cent', { balance: 20_000n }, 10_000n],
    ['one unit below two cents shrinks the target', { balance: 19_999n }, 9_999n],
    ['one and a half cents deposits half a cent', { balance: 15_000n }, 5_000n],
    ['the exact voucher deficit fits above the reserve', { balance: 10_600n }, 600n],
    ['one unit below the voucher deficit refuses', { balance: 10_599n }, 0n],
    ['the reserve alone leaves no deposit', { balance: 10_000n }, 0n],
    ['a wallet below one cent skips the top-up', { balance: 9_999n }, 0n],
    [
      'a larger voucher deficit still fits above the reserve',
      { needed: 30_000n, balance: 40_000n },
      30_000n,
    ],
    [
      'a smaller SDK target stays smaller',
      { suggested: 5_000n, needed: 1_000n, balance: 15_000n },
      5_000n,
    ],
    ['a per-call bound reduces the buffer', { perCall: 15_000n }, 15_000n],
    [
      'an oversized hint leaves a modest buffer',
      { suggested: 1_000_000n, perCall: 1_000_000n },
      250_000n,
    ],
    [
      'only the required deficit may exceed the buffer',
      { suggested: 1_500_000n, needed: 300_000n, perCall: 1_000_000n },
      300_000n,
    ],
    [
      'a deficit larger than the available limit cannot be funded',
      { needed: 300_000n, perCall: 299_999n },
      0n,
    ],
  ])('%s', (_label, o, amount) => {
    expect(size(o)).toBe(amount);
  });
});

describe('UNPAID wallet entries', () => {
  it("pins the constant to the router's announced $0.05 hint (extra.minDeposit 50000)", async () => {
    const scheme = new BatchSettlementEvmScheme('0x0000000000000000000000000000000000000001');
    const requirement = { ...new FakeRouter().requirement, extra: { minDeposit: '50000' } };
    expect(CHANNEL_DEPOSIT_ATOMIC).toBe(BigInt(await scheme.resolveMinDepositHint(requirement)));
  });

  it('keeps a passphrase off the command line and never steers a locked keychain to plaintext (B1, S3)', () => {
    for (const key of ALL_KEYS) {
      const u = unpaid(key)!;
      expect(u.fix, key).not.toContain('TENJIN_WALLET_PASSPHRASE=');
      expect(u.fix, key).not.toContain('--insecure-storage');
      expect(u.fix.startsWith('Ask the person'), key).toBe(false);
      if (u.fix.includes('eververb wallet repair')) expect(u.fix, key).toContain(REPAIR_CLAUSE);
    }
    expect(unpaid('keychain_locked')!.fix).toBe(KEYCHAIN_LOCKED_FIX);
  });

  it('says nothing for an unlock that ran out of time', () => {
    expect(unpaid('unlock_timeout')).toBeNull();
    expect(unpaidSentence('unlock_timeout')).toBeNull();
  });

  it('says nothing when the balance before a deposit could not be read: nothing was paid', () => {
    expect(unpaid('balance_unreadable')).toBeNull();
    expect(unpaidSentence('balance_unreadable', 'person')).toBeNull();
    expect(unpaidSentence('balance_unreadable', 'agent')).toBeNull();
  });
});

describe('unpaidSentence', () => {
  it('does not claim all routing stopped when only a payment was refused', () => {
    for (const why of ALL_KEYS) {
      const sentence = unpaidSentence(why);
      if (sentence !== null) {
        expect(sentence, why).not.toMatch(/not routing calls|routing stopped/i);
        expect(sentence, why).toContain('Free routing still works.');
      }
    }
  });

  it('explains automatic unfunded routing without reopening checkout, while doctor retains its fix', () => {
    expect(unpaidSentence('wallet_low', 'agent')).toContain(
      'balance was too low for this routing fee',
    );
    // Answers that need no payment still come, so it never says routing stopped.
    expect(unpaidSentence('wallet_low')).not.toContain('not routing calls');
    expect(unpaidSentence('wallet_low', 'agent')).not.toMatch(
      /wallet fund|send USDC|add funds|checkout|USDC|RPC|channel|facilitator/i,
    );
    expect(unpaidSentence('wallet_low')).not.toContain('eververb fund');
    expect(unpaid('wallet_low')?.fix).toContain('eververb fund 5');
  });

  // A spend limit is never a funding problem: money cannot help, so neither
  // reader is pointed at checkout. The agent gets the setting to raise; the
  // person, who reads it in chat, is told to ask their agent.
  it.each(['budget_reached', 'limit_below_deposit'])(
    '%s says the balance is fine and how to raise the limit, never checkout',
    (why) => {
      for (const reader of ['person', 'agent'] as const) {
        const sentence = unpaidSentence(why, reader) ?? '';
        expect(sentence).not.toMatch(/eververb fund|wallet fund|checkout/i);
        expect(sentence).toContain('Your balance is fine');
      }
      expect(unpaidSentence(why, 'agent')).toContain('`eververb config set ');
      expect(unpaidSentence(why, 'person')).toMatch(/ask your agent to raise it/i);
      expect(unpaidSentence(why, 'person')).not.toContain('eververb config');
    },
  );
  // User-visible notices name the reason and its recovery action, and no fee
  // amount: only a quote above the ceiling is named, with the price the payer read.
  const EXPECTED: Record<string, string> = {
    no_wallet:
      'EverVerb could not pay the routing fee (this machine has no wallet). Free routing still works. Run `eververb doctor`.',
    wallet_low: 'Your balance was too low for this routing fee. Free routing still works.',
    no_payer:
      'EverVerb could not pay the routing fee (the router charges it, and this session cannot pay it). Free routing still works. Run `eververb doctor`.',
    payment_failed:
      'EverVerb could not pay the routing fee (the routing payment failed). Free routing still works. Run `eververb doctor`.',
    limit_below_deposit:
      'EverVerb could not pay the routing fee (the per-call spend limit cannot cover the routing fee or its deposit). Free routing still works. Your balance is fine; this is the per-call limit. Ask your agent to raise it.',
    budget_reached:
      "EverVerb could not pay the routing fee (today's spend limit is used up). Free routing still works. Your balance is fine, and adding funds would not help. The limit frees up as the 24 hours pass, or ask your agent to raise it.",
    not_allowlisted:
      'EverVerb could not pay the routing fee (allowlistCreators does not include the router). Free routing still works. Run `eververb doctor`.',
    fee_above_ceiling:
      'EverVerb could not pay the routing fee (the router asks more per call than this install agreed to pay). Free routing still works. Your usual tools still work.',
  };

  it('keeps actionable reasons, with no funding imperative in automatic fallback', () => {
    for (const [why, sentence] of Object.entries(EXPECTED)) {
      expect(unpaidSentence(why), why).toBe(sentence);
    }
  });

  it('says nothing for a deposit the background top-up has not made yet', () => {
    expect(unpaidSentence('topping_up')).toBeNull();
    expect(unpaidSentence('deposit_deferred')).toBeNull();
  });

  it('names the deposit and no fee in the deposit line', () => {
    expect(depositSentence(CHANNEL_DEPOSIT_ATOMIC)).toBe(
      'EverVerb set aside $0.05 for routing. It counts toward your spend limits.',
    );
  });

  it('names a repair reason with the clause that keeps the passphrase out of chat', () => {
    expect(unpaidSentence('passphrase_missing')).toBe(
      `EverVerb could not pay the routing fee (${WALLET_REASONS.passphrase_missing.reason}). Free routing still works. ${WALLET_REASONS.passphrase_missing.fix}`,
    );
    expect(unpaidSentence('passphrase_missing')).toContain(REPAIR_CLAUSE);
  });
});
