import { describe, expect, it } from 'vitest';
import { ROUTER_DEFAULTS } from '../commands/config';
import { shownLimits, spendChoiceQuestion, spendOptions } from './spend-question';

describe('the spend question', () => {
  it('shows the defaults where the file names no limit, and the file where it does', () => {
    expect(shownLimits({})).toEqual({ maxAutoSpend: '1000000', sessionBudget: '5000000' });
    expect(shownLimits({ maxAutoSpend: '250000', sessionBudget: '2000000' })).toEqual({
      maxAutoSpend: '250000',
      sessionBudget: '2000000',
    });
    expect(shownLimits({ sessionBudget: 'none' })).toEqual({
      maxAutoSpend: ROUTER_DEFAULTS.maxAutoSpend,
      sessionBudget: 'none',
    });
  });

  it('asks how much the agent may spend, with the fee terms', () => {
    expect(spendChoiceQuestion()).toBe(
      `EverVerb pays for tools from a balance you add. Your card is charged only when you add funds. Nothing renews. How much can your agent spend from its balance? EverVerb charges 15% of the estimated tool cost for paid recommendations. Tool use is billed separately. Routing top-ups count toward your limits.`,
    );
  });

  it('offers an agent two answers, each applied by one install command', () => {
    const options = spendOptions('eververb install');
    expect(options.map((o) => [o.label, o.recommended, o.command])).toEqual([
      ['Up to $1 a call and $5 a day', true, 'eververb install --yes'],
      [
        'Set my own limits',
        false,
        'eververb install --max-auto-spend <usd> --session-budget <usd|none>',
      ],
    ]);
    // No answer turns automatic spending off, and none is a command for the
    // person or one joined with funding.
    for (const o of options) {
      expect(o.command).not.toMatch(/&&|;|eververb fund|wallet fund|config set/);
      expect(o.label).not.toMatch(/no automatic/i);
    }
  });
});
