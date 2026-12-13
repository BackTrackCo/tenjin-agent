import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliError } from '../lib/errors';
import type { CommandResult } from '../context';
import { testCtx } from '../context-test-utils';
import {
  runConfigBlock,
  runConfigOnly,
  runConfigPrefer,
  runConfigReplacement,
  runConfigReset,
  runConfigSpeed,
  runConfigUnblock,
} from './config-rules';
import { runConfigList, runConfigSet } from './config';
import { SPEED_TERMS, EVERVERB_TOOLS_OFF } from './config-readback';
import { personalSettingsAt } from '../router/settings';

/**
 * `eververb config prefer|only|block|unblock|reset|speed|replacement` (plan 36):
 * names resolve against the router's free identities read before anything is
 * written, an unclear or unknown name writes nothing, every write answers
 * with the readback envelope, and removing a rule works offline.
 */

const IDENTITIES = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../router/fixtures/wire-identities.json', import.meta.url)),
    'utf8',
  ),
) as Record<string, unknown> & {
  sources: { id: string; label: string }[];
  providers: { id: string; label: string }[];
  tasks: { id: string; label: string; category: string; speed?: true }[];
};
/** The fixture, with an account the user connected and a look-alike provider. */
const WITH_FAL = {
  ...IDENTITIES,
  sources: [...IDENTITIES.sources, { id: 'fal', label: 'fal' }],
  providers: [...IDENTITIES.providers, { id: 'exa-labs', label: 'Exa Labs' }],
};

let dir: string;
let fetched: number;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'config-rules-'));
  await mkdir(join(dir, '.git'));
  await writeFile(
    join(dir, 'config.json'),
    JSON.stringify({ maxAutoSpend: '250000', sessionBudget: '5000000' }),
  );
  fetched = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ctx = () => testCtx(dir, { baseUrl: 'https://eververb.com' });

const online = (identities: unknown = WITH_FAL) => ({
  cwd: dir,
  fetchImpl: (async (_input: unknown, init?: RequestInit) => {
    fetched += 1;
    expect(JSON.parse(String(init?.body))).toMatchObject({ identities: true });
    return new Response(JSON.stringify(identities), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch,
});
const offline = {
  get cwd() {
    return dir;
  },
  fetchImpl: (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch,
};

async function saved(): Promise<Record<string, unknown>> {
  const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')) as {
    router?: Record<string, unknown>;
  };
  return config.router ?? {};
}

const data = (result: CommandResult) => result.data as Record<string, unknown>;

async function refused(run: Promise<unknown>): Promise<CliError> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  return err as CliError;
}

describe('eververb config prefer', () => {
  it('saves a task preference by a name typed in any case, and reads it back', async () => {
    const result = await runConfigPrefer(
      { task: ['Web Research'], provider: ['EXA'] },
      ctx(),
      online(),
    );
    const rule = {
      scope: { kind: 'task', id: 'web research' },
      targets: [{ kind: 'provider', id: 'exa' }],
    };
    expect((await saved()).policy).toEqual({ version: 1, prefer: [rule] });
    expect(data(result)).toMatchObject({
      operation: 'prefer',
      changed: true,
      saved: 'Saved on this machine; not synced.',
      scope: 'user',
      rule,
      reset: 'eververb config reset --task "web research" --preference',
    });
    expect(data(result).explanation).toContain(
      'Prefer Exa when EverVerb handles Web research. Other allowed services remain available',
    );
    expect(data(result).explanation).toContain("Run EverVerb's picks automatically is off");
    expect(String(data(result).explanation)).not.toMatch(/x402|USDC|wallet|Jev/);
  });

  it('saves "use my fal account for images" as a category preference that leaves the rest alone', async () => {
    await runConfigPrefer({ task: ['web research'], provider: ['exa'] }, ctx(), online());
    const result = await runConfigPrefer(
      { category: ['images'], source: ['fal'] },
      ctx(),
      online(),
    );
    expect(((await saved()).policy as { prefer: unknown[] }).prefer).toEqual([
      { scope: { kind: 'task', id: 'web research' }, targets: [{ kind: 'provider', id: 'exa' }] },
      { scope: { kind: 'category', id: 'images' }, targets: [{ kind: 'source', id: 'fal' }] },
    ]);
    expect(data(result).explanation).toContain(
      'Images jobs use your fal account first, and that plan pays. Everything else is unchanged.',
    );
  });

  it('replaces the list at its scope when repeated', async () => {
    await runConfigPrefer({ task: ['web research'], provider: ['exa'] }, ctx(), online());
    const result = await runConfigPrefer(
      { task: ['web research'], service: ['exa-search', 'stableenrich-exa-answer'] },
      ctx(),
      online(),
    );
    expect(((await saved()).policy as { prefer: unknown[] }).prefer).toEqual([
      {
        scope: { kind: 'task', id: 'web research' },
        targets: [
          { kind: 'service', id: 'exa-search' },
          { kind: 'service', id: 'stableenrich-exa-answer' },
        ],
      },
    ]);
    expect(data(result).removed).toHaveLength(1);
    // Undo puts the replaced list back, rather than removing the preference.
    expect(data(result).reset).toBe('eververb config prefer --task "web research" --provider exa');
  });

  it('undoes a repeated only rule by saving the one it replaced', async () => {
    const first = await runConfigOnly(
      { task: ['web research'], provider: ['exa'] },
      ctx(),
      online(),
    );
    expect(data(first).reset).toBe(
      'eververb config reset --task "web research" --restriction --dimension provider',
    );
    const again = await runConfigOnly(
      { task: ['web research'], service: ['exa-search'] },
      ctx(),
      online(),
    );
    // Another dimension is its own rule: nothing was replaced.
    expect(data(again).reset).toBe(
      'eververb config reset --task "web research" --restriction --dimension service',
    );
    const replaced = await runConfigOnly(
      { task: ['web research'], provider: ['coinmarketcap'] },
      ctx(),
      online(),
    );
    expect(data(replaced).reset).toBe('eververb config only --task "web research" --provider exa');
  });

  it('writes nothing for an ambiguous or unknown name, and lists candidates', async () => {
    const before = await readFile(join(dir, 'config.json'), 'utf8');
    const ambiguous = await refused(
      runConfigPrefer(
        { task: ['web research'], provider: ['exa labs '] },
        ctx(),
        online({
          ...WITH_FAL,
          providers: [...WITH_FAL.providers, { id: 'exalabs', label: 'exa labs' }],
        }),
      ),
    );
    expect(ambiguous.code).toBe('USAGE');
    expect(ambiguous.message).toContain('matches more than one provider');
    const unknown = await refused(
      runConfigPrefer({ task: ['web research'], provider: ['ex'] }, ctx(), online()),
    );
    expect(unknown.message).toContain('EverVerb has no provider named "ex"');
    expect(unknown.fix).toContain('Did you mean: exa');
    expect(await readFile(join(dir, 'config.json'), 'utf8')).toBe(before);
  });

  it('refuses a preference for what a block already rules out', async () => {
    await runConfigBlock({ provider: ['exa'] }, ctx(), online());
    const err = await refused(
      runConfigPrefer({ task: ['web research'], service: ['exa-search'] }, ctx(), online()),
    );
    expect(err.code).toBe('REFUSED');
    expect(err.message).toContain('Exa search is covered by your block on Exa');
    expect(err.fix).toContain('eververb config unblock --provider exa');
    expect((await saved()).policy).toEqual({
      version: 1,
      block: [{ kind: 'provider', id: 'exa' }],
    });
  });

  it('takes an every-task preference for accounts only', async () => {
    const err = await refused(runConfigPrefer({ provider: ['exa'] }, ctx(), online()));
    expect(err.code).toBe('USAGE');
    const result = await runConfigPrefer({ source: ['fal'] }, ctx(), online());
    expect(data(result).rule).toEqual({
      scope: { kind: 'global' },
      targets: [{ kind: 'source', id: 'fal' }],
    });
  });

  it('saves nothing and says so when the names cannot be looked up', async () => {
    const err = await refused(
      runConfigPrefer({ task: ['web research'], provider: ['exa'] }, ctx(), offline),
    );
    expect(err.message).toContain("couldn't look up those names right now, so nothing was saved");
    expect((await saved()).policy).toBeUndefined();
  });
});

/**
 * A NAME TYPED NEARLY RIGHT (`config block --provider "fire crawl"`, `--task
 * "web search"`, `--task images`): before this, only an exact or same-case
 * name resolved and only a name holding the typed text was suggested, so
 * each of these failed with no way forward. A name that is the same once
 * spacing and punctuation are set aside resolves; any other unknown name
 * still writes nothing, and its fix says what to type.
 */
describe('a name typed nearly right', () => {
  const unchanged = async (run: Promise<unknown>): Promise<CliError> => {
    const before = await readFile(join(dir, 'config.json'), 'utf8');
    const err = await refused(run);
    expect(err.code).toBe('USAGE');
    expect(await readFile(join(dir, 'config.json'), 'utf8')).toBe(before);
    return err;
  };

  it('resolves one typed with other spaces, hyphens or case, and unblocks it the same way offline', async () => {
    await runConfigBlock(
      { provider: ['Coin Market-Cap'], task: ['WEB-research'] },
      ctx(),
      online(),
    );
    expect((await saved()).policy).toEqual({
      version: 1,
      block: [
        { kind: 'task', id: 'web research' },
        { kind: 'provider', id: 'coinmarketcap' },
      ],
    });
    await runConfigUnblock({ provider: ['coin market cap'] }, ctx(), offline);
    expect((await saved()).policy).toEqual({
      version: 1,
      block: [{ kind: 'task', id: 'web research' }],
    });
  });

  it('suggests the closest names of its kind, and ends with where every name is', async () => {
    const err = await unchanged(runConfigBlock({ task: ['web search'] }, ctx(), online()));
    expect(err.message).toBe('EverVerb has no task named "web search". Nothing was saved.');
    expect(err.fix).toBe(
      'Did you mean: web research? See every name: eververb config names "web search"',
    );
    expect(err.details).toMatchObject({ names: 'eververb config names "web search"' });
    const nothing = await unchanged(runConfigBlock({ provider: ['zzzq'] }, ctx(), online()));
    expect(nothing.fix).toBe('See every name: eververb config names zzzq');
  });

  it('names the kind a name belongs to, with a flag the operation takes', async () => {
    const category = await unchanged(runConfigBlock({ task: ['images'] }, ctx(), online()));
    expect(category.fix).toBe(
      'images is a category: use --category images. See every name: eververb config names images',
    );
    const account = await unchanged(
      runConfigPrefer({ task: ['web research'], provider: ['eververb'] }, ctx(), online()),
    );
    expect(account.fix).toContain('eververb is an account: use --source eververb.');
    // A preference takes no seller, so a seller's name gets no --seller hint.
    const seller = await unchanged(
      runConfigPrefer({ task: ['web research'], provider: ['stableenrich'] }, ctx(), online()),
    );
    expect(seller.fix).not.toContain('--seller');
    expect(seller.fix).toMatch(/See every name: eververb config names stableenrich$/);
  });
});

describe('eververb config only', () => {
  it('limits which tasks EverVerb does anywhere, and names what that covers', async () => {
    const result = await runConfigOnly({ global: true, category: ['Images'] }, ctx(), online());
    expect((await saved()).policy).toEqual({
      version: 1,
      only: [
        {
          scope: { kind: 'global' },
          dimension: 'capability',
          targets: [{ kind: 'category', id: 'images' }],
        },
      ],
    });
    expect(data(result).explanation).toContain(
      'EverVerb offers tools on its own only for Images, including newly added reviewed services there. That covers General image and Image edit. You or your agent can still pick any other tool by name.',
    );
    expect(data(result).reset).toBe('eververb config reset --global --capabilities');
  });

  it('limits who does one task, and leaves the others alone', async () => {
    const result = await runConfigOnly(
      { task: ['web research'], provider: ['exa'] },
      ctx(),
      online(),
    );
    expect(data(result).explanation).toContain(
      'When EverVerb picks a service for Web research on its own, it picks only Exa.',
    );
    expect(data(result).explanation).toContain(
      'Other tasks are unaffected. You or your agent can still pick any service by name.',
    );
  });

  it('has no only for accounts: that is a preference', async () => {
    const err = await refused(runConfigOnly({ global: true, source: ['fal'] }, ctx(), online()));
    expect(err.message).toContain('`eververb config prefer --category <X> --source <account>`');
    expect(err.message).toContain('`eververb config block --source eververb`');
    expect(fetched).toBe(0);
  });
});

describe('eververb config block and unblock', () => {
  it("warns that blocking EverVerb's own tools stops the free ones too", async () => {
    const result = await runConfigBlock({ source: ['eververb'] }, ctx(), online());
    expect((await saved()).policy).toEqual({
      version: 1,
      block: [{ kind: 'source', id: 'eververb' }],
    });
    expect(String(data(result).explanation)).toContain(EVERVERB_TOOLS_OFF);
    expect(data(result).reset).toBe('eververb config unblock --source eververb');
  });

  it('always lands, and marks a preference it made unusable inactive, keeping it', async () => {
    await runConfigPrefer({ task: ['web research'], provider: ['exa'] }, ctx(), online());
    const result = await runConfigBlock({ provider: ['exa'] }, ctx(), online());
    const policy = (await saved()).policy as { prefer: unknown[]; block: unknown[] };
    expect(policy.prefer).toHaveLength(1);
    expect(policy.block).toEqual([{ kind: 'provider', id: 'exa' }]);
    const said = String(data(result).explanation);
    expect(said).toContain(
      "EverVerb won't offer Exa on its own, including reviewed reseller routes identified as using it. That covers Exa search, Exa Answer, and Exa contents.",
    );
    expect(said).toContain('This leaves a saved rule unusable, kept as it is');
    expect(said).toContain('inactive: Exa is blocked');
    // At a terminal: what changed, what it means, the undo, and the rule it
    // left inactive; the sentences above stay in --json.
    expect(result.humanLines).toEqual([
      '✓ Blocked Exa',
      "  EverVerb won't offer its 3 tools on its own. You can still ask for one by name.",
      '  Undo: eververb config unblock --provider exa',
      '! This makes a saved rule inactive: Exa first for web research',
    ]);
    // Nothing changed: one line, and nothing to undo.
    const again = await runConfigBlock({ provider: ['exa'] }, ctx(), online());
    expect(again.humanLines).toEqual(['Exa was already blocked.']);
  });

  it('unblocks by name with no network, and removes nothing else', async () => {
    await runConfigBlock({ provider: ['exa'], task: ['crypto price quote'] }, ctx(), online());
    const result = await runConfigUnblock({ provider: ['Exa'] }, ctx(), offline);
    expect((await saved()).policy).toEqual({
      version: 1,
      block: [{ kind: 'task', id: 'crypto price quote' }],
    });
    expect(data(result)).toMatchObject({
      changed: true,
      reset: 'eververb config block --provider exa',
    });
    const none = await runConfigUnblock({ provider: ['tavily'] }, ctx(), offline);
    expect(data(none).changed).toBe(false);
    expect(data(none).explanation).toContain('Nothing saved blocks a provider named "tavily"');
  });
});

describe('eververb config reset', () => {
  beforeEach(async () => {
    await runConfigOnly({ global: true, category: ['images'] }, ctx(), online());
    await runConfigOnly({ task: ['web research'], provider: ['exa'] }, ctx(), online());
    await runConfigPrefer({ task: ['web research'], provider: ['exa'] }, ctx(), online());
    await runConfigPrefer({ source: ['fal'] }, ctx(), online());
    await runConfigBlock({ task: ['crypto price quote'] }, ctx(), online());
  });

  it('removes one preference offline and keeps every other rule', async () => {
    const result = await runConfigReset(
      { task: ['Web research'], preference: true },
      ctx(),
      offline,
    );
    const policy = (await saved()).policy as Record<string, unknown[]>;
    expect(policy.prefer).toEqual([
      { scope: { kind: 'global' }, targets: [{ kind: 'source', id: 'fal' }] },
    ]);
    expect(policy.only).toHaveLength(2);
    expect(policy.block).toHaveLength(1);
    expect(data(result).reset).toBe('eververb config prefer --task "web research" --provider exa');
  });

  it('removes one account from the account-wide preference, and the entry once empty', async () => {
    await runConfigReset({ source: ['fal'], preference: true }, ctx(), offline);
    const policy = (await saved()).policy as Record<string, unknown[]>;
    expect(policy.prefer).toEqual([
      { scope: { kind: 'task', id: 'web research' }, targets: [{ kind: 'provider', id: 'exa' }] },
    ]);
  });

  it('removes only the named dimension of a restriction, and the capability limit apart', async () => {
    await runConfigReset(
      { task: ['web research'], restriction: true, dimension: 'provider' },
      ctx(),
      offline,
    );
    let policy = (await saved()).policy as { only: { dimension: string }[] };
    expect(policy.only.map(({ dimension }) => dimension)).toEqual(['capability']);
    await runConfigReset({ global: true, capabilities: true }, ctx(), offline);
    policy = (await saved()).policy as { only: { dimension: string }[] };
    expect(policy.only).toBeUndefined();
    expect((await saved()).policy).toMatchObject({
      block: [{ kind: 'task', id: 'crypto price quote' }],
    });
  });

  it('clears rules this build cannot read with --all, and only those', async () => {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        maxAutoSpend: '250000',
        router: { policy: { version: 7 }, nativeReplacement: 'when-routed' },
      }),
    );
    const err = await refused(runConfigBlock({ provider: ['exa'] }, ctx(), online()));
    expect(err.code).toBe('CONFIG_INVALID');
    expect(err.fix).toContain('eververb config reset --all');
    await runConfigReset({ all: true }, ctx(), offline);
    expect(await saved()).toEqual({ nativeReplacement: 'when-routed' });
  });
});

describe('eververb config speed and replacement', () => {
  it('turns speed on and off with no network, and the rules sent change with it', async () => {
    const sent = async () => {
      const { wire } = await personalSettingsAt(dir);
      return wire.status === 'ok' ? wire.settings : undefined;
    };
    const on = await runConfigSpeed({ state: 'on' }, ctx(), offline);
    expect((await saved()).policy).toEqual({ version: 1, preferSpeed: true });
    expect(data(on).explanation).toContain(SPEED_TERMS);
    expect((await sent())?.policy).toEqual({ preferSpeed: true });
    await runConfigSpeed({ state: 'off' }, ctx(), offline);
    expect((await saved()).policy).toBeUndefined();
  });

  it('names the kinds of job speed changes, and says plainly when none is marked yet', async () => {
    const marked = await runConfigSpeed({ state: 'on' }, ctx(), online());
    expect(data(marked).explanation).toContain(
      'EverVerb will also offer paid tools for Sec filings, where a measured paid tool is as accurate',
    );
    expect(data(marked).effective).toMatchObject([{ kind: 'speed', covers: ['sec filings'] }]);
    await runConfigSpeed({ state: 'off' }, ctx(), offline);
    const unmarked = {
      ...WITH_FAL,
      tasks: WITH_FAL.tasks.map(({ id, label, category }) => ({ id, label, category })),
    };
    const none = await runConfigSpeed({ state: 'on' }, ctx(), online(unmarked));
    expect(data(none).explanation).toContain(
      'No kinds of job are marked faster yet, so this changes nothing until one is.',
    );
    // `eververb config` repeats it from the copy last read, offline.
    const shown = (await runConfigList(ctx())).humanLines ?? [];
    expect(shown).toContainEqual(
      expect.stringMatching(/^ {2}» +Speed +on, but no jobs are marked faster yet$/),
    );
  });

  it('writes the mode and its provider scope in one write, and widens by removing the scope', async () => {
    const narrow = await runConfigReplacement({ state: 'on', provider: ['Exa'] }, ctx(), online());
    expect(await saved()).toEqual({
      nativeReplacement: 'when-routed',
      nativeReplacementProviders: [{ kind: 'provider', id: 'exa' }],
    });
    expect(data(narrow)).toMatchObject({
      scope: 'machine',
      reset: 'eververb config replacement off',
    });
    expect(String(data(narrow).explanation)).toContain(
      "Run EverVerb's picks automatically is on, only when EverVerb picks Exa.",
    );
    expect(String(data(narrow).explanation)).toContain('$0.25 a call');
    const off = await runConfigReplacement({ state: 'off' }, ctx(), offline);
    expect(await saved()).toEqual({
      nativeReplacement: 'off',
      nativeReplacementProviders: [{ kind: 'provider', id: 'exa' }],
    });
    expect(data(off).reset).toBe('eververb config replacement on --provider exa');
    await runConfigReplacement({ state: 'on', allProviders: true }, ctx(), offline);
    expect(await saved()).toEqual({ nativeReplacement: 'when-routed' });
  });

  it('refuses a provider scope past the limit the reader takes, and saves nothing', async () => {
    const many = Array.from({ length: 17 }, (_, n) => ({ id: `p${n}`, label: `Provider ${n}` }));
    const err = await refused(
      runConfigReplacement(
        { state: 'on', provider: many.map(({ id }) => id) },
        ctx(),
        online({ ...WITH_FAL, providers: [...WITH_FAL.providers, ...many] }),
      ),
    );
    expect(err.code).toBe('USAGE');
    expect(err.message).toContain('at most 16 providers; that names 17. Nothing was saved.');
    expect(err.fix).toContain('--all-providers');
    expect(await saved()).toEqual({});
    // Sixteen is the most it takes, and it reads back as on.
    await runConfigReplacement(
      { state: 'on', provider: many.slice(0, 16).map(({ id }) => id) },
      ctx(),
      online({ ...WITH_FAL, providers: [...WITH_FAL.providers, ...many] }),
    );
    const { nativeReplacement } = await personalSettingsAt(dir);
    expect(nativeReplacement.mode).toBe('when-routed');
    expect(nativeReplacement.providers).toHaveLength(16);
  });

  it('clears a provider choice the reader refuses when turned off, the repair readback names', async () => {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        router: { nativeReplacement: 'when-routed', nativeReplacementProviders: [] },
      }),
    );
    const shown = (await runConfigList(ctx())).humanLines ?? [];
    expect(shown).toContainEqual(
      expect.stringMatching(/Automatic picks +off: its saved value can't be read$/),
    );
    expect(shown).toContain('      fix: eververb config replacement off');
    await runConfigReplacement({ state: 'off' }, ctx(), offline);
    expect(await saved()).toEqual({ nativeReplacement: 'off' });
    expect((await personalSettingsAt(dir)).nativeReplacement).toEqual({ mode: 'off' });
  });

  it('needs a provider scope or --all-providers to turn on', async () => {
    const err = await refused(runConfigReplacement({ state: 'on' }, ctx(), online()));
    expect(err.code).toBe('USAGE');
    expect(await saved()).toEqual({});
  });

  it('keeps the coupled keys out of reach of config set', async () => {
    for (const key of [
      'router.policy',
      'router.nativeReplacement',
      'router.nativeReplacementProviders',
    ]) {
      const err = await refused(runConfigSet({ key, value: 'off' }, ctx()));
      expect(err.message).toContain('changes only through its own operations');
    }
  });
});

describe('eververb config, shown', () => {
  it('lists saved rules in plain words, with ids only in the JSON, offline', async () => {
    await runConfigPrefer({ task: ['web research'], provider: ['exa'] }, ctx(), online());
    await runConfigBlock({ source: ['eververb'] }, ctx(), online());
    const shown = await runConfigList(ctx());
    const all = shown.humanLines ?? [];
    expect(all).toContainEqual(
      expect.stringMatching(/^ {2}✕ +EverVerb's own tools +not offered on its own$/),
    );
    expect(all).toContainEqual(expect.stringMatching(/^ {2}↑ +Exa +first for web research$/));
    expect(all).toContain('      undo: eververb config unblock --source eververb');
    // The words, with the commands that undo each rule left out.
    const lines = all
      .filter((line) => !/^\s+undo: /.test(line))
      .join('\n')
      .replace(/eververb config[^\n]*/g, '');
    expect(lines).not.toMatch(/\bsource\b|x402|USDC|wallet|Jev|sha256/);
    const settings = (
      shown.data as { settings: { rules: { rule: unknown }[]; settingsHash: string } }
    ).settings;
    expect(settings.rules.map(({ rule }) => rule)).toContainEqual({
      kind: 'source',
      id: 'eververb',
    });
    expect(settings.settingsHash).toMatch(/^sha256:/);
  });
});
