import { describe, expect, it, vi } from 'vitest';
import { captureCtx } from '../context-test-utils';
import type { WalletOutcome } from '../commands/install-wallet';
import { finishTerminalFunding, fundingOncePerRun, fundStep } from './install-funding';
import { selectOne } from '../lib/clack';

vi.mock('../lib/clack', () => ({
  selectOne: vi.fn(async (options: { initialValue: string }) => options.initialValue),
}));

const wallet: WalletOutcome = {
  status: 'created',
  address: '0x1111111111111111111111111111111111111111',
  signing: { status: 'ready', source: 'file' },
};

async function setup() {
  const funding = await fundStep(wallet, 'unused', {}, 'eververb fund 5');
  const capture = captureCtx('/unused', { isTTY: true, json: false });
  return {
    ...capture,
    result: {
      data: { nextSteps: [funding!.step], disclosure: ['sharing'], next: 'Start a new session.' },
      humanLines: ['EverVerb is installed.'],
      humanTail: ['', 'Limits    $0.25 a call · $5.00 a day', '', 'Next: Start a new session.'],
    },
  };
}

describe('installation funding', () => {
  it.each(['blocked', 'unknown', 'key', 'passphrase'] as const)(
    'does not offer funds for a wallet with %s signing access',
    async (mode) => {
      const candidate = { ...wallet, status: 'existing' as const };
      if (mode === 'blocked')
        candidate.signing = {
          status: 'blocked',
          reason: 'passphrase_missing',
          detail: 'No saved passphrase',
          fix: 'Repair the wallet',
        };
      else if (mode === 'unknown')
        candidate.signing = { status: 'unknown', reason: 'check_failed', detail: 'Check failed' };
      else candidate.shellOnly = mode;
      const walletBalance = vi.fn(async () => 0n);
      expect(
        await fundStep(candidate, 'unused', { walletBalance }, 'eververb fund 5'),
      ).toBeUndefined();
      expect(walletBalance).not.toHaveBeenCalled();
    },
  );

  it('recommends funding and opens checkout when the person accepts that choice', async () => {
    const { ctx, result } = await setup();
    const fund = vi.fn(async () => ({
      data: { funded: true, pollStatus: 'arrived', balance: { atomic: '5000000', usd: '5' } },
      humanLines: ['  Balance   $5.00'],
    }));
    const out = await finishTerminalFunding(result, ctx, { isInteractive: true, fund });
    expect(selectOne).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Add funds to your balance now? You pay once.',
        initialValue: 'fund',
        choices: expect.arrayContaining([
          expect.objectContaining({ value: 'fund', label: 'Add funds: pay or use a code' }),
        ]),
      }),
    );
    // Install's own checkout: it watches the payment land, under install's heading,
    // and a Ctrl-C there, which ends the process, still prints the rest of the receipt.
    expect(fund).toHaveBeenCalledWith(ctx, {
      amountUsd: '5',
      source: 'install',
      header: false,
      onStopLines: result.humanTail,
    });
    expect(out.humanLines).toEqual(['', 'Balance   $5.00']);
    // The limits, the next step and the disclosure still close the output.
    expect(out.humanTail).toEqual(result.humanTail);
    expect(result.data).toMatchObject({
      nextSteps: [
        {
          options: [
            { id: 'fund', recommended: true },
            { id: 'later', recommended: false },
          ],
        },
      ],
    });
  });

  it('does not ask when stdout is a terminal but stdin is a pipe', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
    try {
      const { ctx, result, stdout } = await setup();
      const ask = vi.fn();
      const fund = vi.fn();
      expect(await finishTerminalFunding(result, ctx, { ask, fund })).toBe(result);
      expect(ask).not.toHaveBeenCalled();
      expect(fund).not.toHaveBeenCalled();
      expect(stdout()).toBe('');
    } finally {
      if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it('offers once when both host installers share the same wallet', async () => {
    const once = fundingOncePerRun();
    const claude = await once(wallet, 'unused', {}, 'eververb fund 5');
    const codex = await once(wallet, 'unused', {}, 'eververb fund 5');
    expect(claude?.step?.options.map((option) => option.command)).toEqual([
      'eververb fund 5 --source install',
      null,
    ]);
    expect(codex).toBeUndefined();
  });

  it.each(['later', null] as const)(
    'keeps setup intact without checkout after a %s answer',
    async (answer) => {
      const { ctx, result, stdout } = await setup();
      const fund = vi.fn();
      const out = await finishTerminalFunding(result, ctx, {
        isInteractive: true,
        ask: async () => answer,
        fund,
      });
      expect(stdout()).toContain('EverVerb is installed.');
      expect(fund).not.toHaveBeenCalled();
      expect(out.humanLines).toEqual([]);
      expect(out.humanTail).toEqual(result.humanTail);
      expect(out.data).toEqual(result.data);
    },
  );

  it('opens checkout only after yes, between the receipt and its tail', async () => {
    const { ctx, result, stdout } = await setup();
    const fund = vi.fn(async () => {
      // The receipt is out before checkout; the next step comes after it.
      expect(stdout()).toContain('EverVerb is installed.');
      expect(stdout()).not.toContain('Next:');
      return { data: { funded: false, pollStatus: 'timed-out' }, humanLines: [] };
    });
    const out = await finishTerminalFunding(result, ctx, {
      isInteractive: true,
      ask: async () => 'fund',
      fund,
    });
    expect(fund).toHaveBeenCalledTimes(1);
    expect(out.humanLines?.join(' ')).toContain("hasn't reached your balance yet");
    expect(out.humanLines?.join(' ')).not.toContain('`eververb');
    expect(out.humanTail).toEqual(result.humanTail);
  });

  it('opens the card form at the --fund amount', async () => {
    const { ctx, result } = await setup();
    const fund = vi.fn(async () => ({
      data: { funded: false, nothingCharged: true },
      humanLines: [],
    }));
    await finishTerminalFunding(result, ctx, {
      isInteractive: true,
      ask: async () => 'fund',
      amountUsd: '7',
      fund,
    });
    expect(fund).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountUsd: '7' }));
  });

  it('does not turn --yes into checkout consent', async () => {
    const { ctx, result, stdout } = await setup();
    const ask = vi.fn();
    const fund = vi.fn();
    expect(
      await finishTerminalFunding(result, ctx, { yes: true, isInteractive: true, ask, fund }),
    ).toBe(result);
    expect(ask).not.toHaveBeenCalled();
    expect(fund).not.toHaveBeenCalled();
    expect(stdout()).toBe('');
  });

  it.each([
    { json: true, isTTY: true },
    { json: false, isTTY: false },
  ])('does not prompt or open checkout for machine output %j', async (mode) => {
    const { result } = await setup();
    const { ctx, stdout } = captureCtx('/unused', mode);
    const ask = vi.fn();
    const fund = vi.fn();
    expect(await finishTerminalFunding(result, ctx, { isInteractive: true, ask, fund })).toBe(
      result,
    );
    expect(ask).not.toHaveBeenCalled();
    expect(fund).not.toHaveBeenCalled();
    expect(stdout()).toBe('');
  });

  it('keeps installation and activation successful when checkout fails', async () => {
    const { ctx, result, stdout } = await setup();
    const out = await finishTerminalFunding(result, ctx, {
      isInteractive: true,
      ask: async () => 'fund',
      fund: async () => {
        throw new Error('offline');
      },
    });
    expect(stdout()).toContain('EverVerb is installed.');
    expect(out.humanTail).toContain('Next: Start a new session.');
    expect(out.humanLines?.join(' ')).toContain('EverVerb remains installed');
    expect(out.humanLines?.join(' ')).toContain('Ask your agent to add funds later');
    expect(out.humanLines?.join(' ')).not.toContain('`eververb');
    expect(out.data).toEqual(result.data);
  });

  describe('with an amount named by --fund', () => {
    const existing = { ...wallet, status: 'existing' as const };
    const commands = (out: Awaited<ReturnType<typeof fundStep>>) =>
      out?.step?.options.map((option) => option.command);

    // A balance never stands in for a named top-up: $0.01 cannot pay for much.
    it.each([
      ['an empty wallet', 0n],
      ['a wallet with $0.01', 10_000n],
      ['a wallet with more than the chosen $7', 50_000_000n],
    ])('hands back the step for the chosen amount for %s', async (_name, atomic) => {
      const walletBalance = vi.fn(async () => atomic);
      const out = await fundStep(existing, 'unused', { walletBalance }, 'eververb fund 7', true);
      expect(commands(out)).toEqual(['eververb fund 7 --source install', null]);
    });

    it('still says only that the balance is unknown when it cannot be checked', async () => {
      const out = await fundStep(
        existing,
        'unused',
        {
          walletBalance: async () => {
            throw new Error('offline');
          },
        },
        'eververb fund 7',
        true,
      );
      expect(out?.step).toBeUndefined();
      expect(out?.warning).toContain('does not mean you need to add money again');
    });

    it('offers nothing for a wallet that cannot sign', async () => {
      const walletBalance = vi.fn(async () => 10_000n);
      const out = await fundStep(
        {
          ...existing,
          signing: { status: 'unknown', reason: 'check_failed', detail: 'Check failed' },
        },
        'unused',
        { walletBalance },
        'eververb fund 7',
        true,
      );
      expect(out).toBeUndefined();
      expect(walletBalance).not.toHaveBeenCalled();
    });

    it('leaves a plain install with a funded wallet without a step', async () => {
      const out = await fundStep(
        existing,
        'unused',
        { walletBalance: async () => 10_000n },
        'eververb fund 5',
      );
      expect(out).toBeUndefined();
    });
  });

  it('does not suggest another payment when an existing balance is unknown', async () => {
    const out = await fundStep(
      { ...wallet, status: 'existing' },
      'unused',
      {
        walletBalance: async () => {
          throw new Error('offline');
        },
      },
      'eververb fund 5',
    );
    expect(out?.step).toBeUndefined();
    expect(out?.warning).toContain('does not mean you need to add money again');
    expect(out?.warning).toContain('Ask your agent to check your balance later');
  });
});
