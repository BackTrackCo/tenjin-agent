import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildProgram, main } from './cli';
import { PERMISSIONS_DOC_URL } from './lib/permissions';
import { BUILT_IN_SOURCE } from './router/settings-wire';
import { captureIo } from './context-test-utils';

// The dispatcher runs the update check and the skills self-heal after every
// command, and the cases below would otherwise let one reach the npm registry and
// the other rewrite the developer's own ~/.claude/skills. CI is the production
// skip signal for the check, so setting it keeps this file offline through the
// same door a build machine uses; the heal is bounded by pointing HOME and the
// data dir at a sandbox for the whole file.
let sandbox: string;
const prevEnv: Record<string, string | undefined> = {};
beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'eververb-sandbox-'));
  for (const key of ['CI', 'HOME', 'TENJIN_DATA_DIR']) prevEnv[key] = process.env[key];
  process.env.CI = '1';
  process.env.HOME = join(sandbox, 'home');
  // The sandbox's OWN default, not a second location: the skills heal stands
  // down when TENJIN_DATA_DIR points away from the machine default, so pointing
  // it somewhere else here would skip the heal and make the cases below pass for
  // the wrong reason. HOME is what bounds this file to the sandbox; this line
  // only makes the data dir explicit at the same place the default resolves to.
  process.env.TENJIN_DATA_DIR = join(sandbox, 'home', '.tenjin');
});
afterAll(async () => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(sandbox, { recursive: true, force: true });
});

// This file covers the DISPATCHER only — argument routing, the one-JSON-object
// contract, global-flag handling, and exit-code classes. It never invokes a
// feature command body (doctor/config/wallet, implemented separately): those do
// real I/O (network, filesystem, stdin), so every case here is driven to a
// deterministic, offline dispatcher-level outcome instead of a command result.
describe('main', () => {
  /**
   * `eververb config --help` IS HOW AN AGENT FINDS THE SETTINGS OPERATIONS: the
   * MCP instructions send it to `eververb config <command> --help` for the
   * flags and `eververb config names <word>` for the names. The group's help is
   * written by hand, so a command registered under it and missing from it is
   * one an agent never finds; each operation's own help carries examples, and
   * those that take a name point at where the names are.
   */
  it('lists every config command in `eververb config --help`, each with its own help', async () => {
    const cap = captureIo();
    expect(await main(['config', '--help'], cap.io)).toBe(0);
    const help = cap.stdout();
    const config = buildProgram(captureIo().io, () => {}).commands.find(
      (command) => command.name() === 'config',
    );
    // A hidden dev door is in no help, so it is not listed there.
    const operations =
      config
        ?.createHelp()
        .visibleCommands(config)
        .map((command) => command.name()) ?? [];
    expect(operations).toEqual(
      expect.arrayContaining(['names', 'block', 'unblock', 'prefer', 'only', 'reset', 'speed']),
    );
    for (const operation of operations) {
      // A row of its own: "  block / unblock", "  eververb config names [word]".
      expect(help, operation).toMatch(
        new RegExp(`^  (?:eververb config )?(?:[^/\\n]+ / )?${operation}\\b`, 'm'),
      );
      const leaf = captureIo();
      expect(await main(['config', operation, '--help'], leaf.io)).toBe(0);
      expect(leaf.stdout(), operation).toContain(`$ eververb config ${operation}`);
    }
    for (const operation of ['prefer', 'only', 'block', 'unblock', 'reset', 'replacement']) {
      const leaf = captureIo();
      await main(['config', operation, '--help'], leaf.io);
      expect(leaf.stdout(), operation).toContain('Find names: eververb config names <word>');
    }
  });

  it('names the source id that `block --source` takes for the built-in tools', async () => {
    const leaf = captureIo();
    await main(['config', 'block', '--help'], leaf.io);
    const named = /or (\S+) for EverVerb's own tools/.exec(leaf.stdout())?.[1];
    expect(named).toBe(BUILT_IN_SOURCE);
  });

  // commander reads `config blok` as an operand of `config`, which would
  // fail as "too many arguments" with nothing to go on.
  it('answers a mistyped config command with the one it could mean', async () => {
    const cap = captureIo();
    expect(await main(['config', 'blok'], cap.io)).toBe(2);
    expect(JSON.parse(cap.stdout()).error).toMatchObject({
      code: 'USAGE',
      fix: 'Did you mean: block? See eververb config --help.',
    });
  });

  // `config --all` is the listing's own flag, and commander hands a parent its
  // flag wherever it is placed: `config reset --all` must still reach reset.
  it('still resets every rule with `config reset --all`', async () => {
    const work = join(sandbox, 'work');
    await mkdir(join(work, '.git'), { recursive: true });
    const prev = process.cwd();
    process.chdir(work);
    try {
      const reset = captureIo();
      expect(await main(['config', 'reset', '--all', '--json'], reset.io)).toBe(0);
      expect(JSON.parse(reset.stdout())).toMatchObject({
        ok: true,
        data: { operation: 'reset', changed: false },
      });
    } finally {
      process.chdir(prev);
    }
  });

  it('unknown command exits 2 with exactly one JSON error object', async () => {
    const cap = captureIo();
    const code = await main(['bogus'], cap.io);
    expect(code).toBe(2);
    const parsed = JSON.parse(cap.stdout());
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('USAGE');
    // Not a TTY: no human decoration leaks to stderr.
    expect(cap.stderr()).toBe('');
  });

  // A hook arm this binary does not know is not a usage error: Claude Code
  // treats a non-zero hook exit as a block of the matched tool, so a hooks
  // file written by a newer `eververb install` would otherwise break every such
  // call until the binary caught up (#387's `Agent|Task` arm on alpha.16).
  it('an unknown hook arm exits 0 with nothing on stdout', async () => {
    for (const argv of [
      ['hook', 'no-such-arm'],
      ['hook', 'no-such-arm', '--base-url', 'http://127.0.0.1:1'],
      ['hook', 'no-such-arm', 'extra', '--json'],
    ]) {
      const cap = captureIo();
      expect(await main(argv, cap.io), argv.join(' ')).toBe(0);
      expect(cap.stdout(), argv.join(' ')).toBe('');
      expect(cap.stderr(), argv.join(' ')).toBe('');
    }
  });

  it('bare invocation exits 2 with the usage contract', async () => {
    const cap = captureIo();
    const code = await main([], cap.io);
    expect(code).toBe(2);
    expect(JSON.parse(cap.stdout()).error.code).toBe('USAGE');
  });

  // The already-paid message in the `request` tool sends the agent to a bare
  // `eververb payments`; it once exited 2 because only `reconcile` existed. The
  // list reads the local ledger and nothing else, so it runs here offline.
  it('a bare `eververb payments` lists the ledger rather than failing on usage', async () => {
    const cap = captureIo();
    expect(await main(['payments'], cap.io)).toBe(0);
    const parsed = JSON.parse(cap.stdout());
    expect(parsed).toMatchObject({ ok: true, command: 'payments', data: { total: 0 } });
  });

  /**
   * The shape `eververb --help` is expected to hold (clig.dev's "display the most
   * common flags and commands at the start", gh's grouped root list): five
   * headings, one line per command, the globals listed once, and examples plus
   * pointers at the end. A command that lands outside them falls into
   * commander's ungrouped `Commands:` bucket, which is what this catches.
   */
  it('files every command under its heading, in order', async () => {
    const cap = captureIo();
    expect(await main(['--help'], cap.io)).toBe(0);
    const help = cap.stdout();
    const groups = ['Setup:', 'Wallet:', 'Integration:'];
    const at = groups.map((group) => help.indexOf(group));
    expect(at.filter((i) => i === -1)).toEqual([]);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(help).not.toMatch(/^Commands:$/m);
  });

  /**
   * gh, git, cargo and docker all take both spellings, so this one does too.
   * The heading matters as much as the command: `help` is the one command
   * commander files itself, and an ungrouped one is exactly the stray
   * `Commands:` block the case above forbids. Exit 0, because the text was
   * asked for — a bare `eververb` is the usage error, and stays one.
   */
  it('takes `eververb help <command>` as well as `<command> --help`', async () => {
    const root = captureIo();
    expect(await main(['--help'], root.io)).toBe(0);
    expect(root.stdout()).toContain('help [command]');

    const cap = captureIo();
    expect(await main(['help', 'status'], cap.io)).toBe(0);
    expect(cap.stdout()).toContain('Usage: eververb status');
  });

  // A pointer in help has to work from wherever the reader is standing, which is
  // their own project and not this package. A repo-relative `docs/...` path reads
  // as a file they can open and is not one.
  it('points the allowlist help at the permissions URL, not a relative path', async () => {
    const cap = captureIo();
    expect(await main(['install', '--help'], cap.io)).toBe(0);
    const help = cap.stdout();
    expect(help).toContain(PERMISSIONS_DOC_URL);
    expect(help).not.toMatch(/(?<!\/)docs\/agent-permissions\.md/);
  });

  it('cannot select internal router execution from the CLI', async () => {
    const cap = captureIo();
    expect(await main(['pay', 'https://example.com', '--execution', 'router'], cap.io)).toBe(2);
  });

  it("accepts the plugin's own flag on the MCP server", async () => {
    const cap = captureIo();
    expect(await main(['mcp', '--plugin', '--help'], cap.io)).toBe(0);
    expect(cap.stdout()).not.toContain('--plugin');
  });

  it('bare invocation at a TTY: commander help on stderr, stdout empty (no envelope)', async () => {
    const cap = captureIo(true);
    const code = await main([], cap.io);
    expect(code).toBe(2);
    expect(cap.stdout()).toBe(''); // no JSON envelope, no duplicate human line
    expect(cap.stderr()).toContain('Usage:'); // commander's help text stands alone
  });

  // The output contract at the dispatcher level, driven by a command's offline
  // validation throw (`config set <unknown-key>` fails before any I/O).
  describe('output contract (human-first at a TTY)', () => {
    const bad = ['config', 'set', 'no-such-key', 'x'];

    it('at a TTY without --json, prints the human error to stdout and no envelope', async () => {
      const cap = captureIo(true);
      const code = await main(bad, cap.io);
      expect(code).toBe(2);
      expect(cap.stdout()).toContain('error:');
      expect(cap.stdout()).not.toContain('schemaVersion'); // no JSON envelope
      expect(cap.stderr()).toBe('');
    });

    it('when stdout is piped (not a TTY), prints the JSON envelope', async () => {
      const cap = captureIo(false);
      await main(bad, cap.io);
      expect(JSON.parse(cap.stdout()).error.code).toBe('USAGE');
    });

    it('--json forces the envelope even at a TTY', async () => {
      const cap = captureIo(true);
      await main(['--json', ...bad], cap.io);
      expect(JSON.parse(cap.stdout()).error.code).toBe('USAGE');
    });
  });

  // Same contract, but for a commander PARSE error (unknown command) rather than a
  // command's own validation throw. Here commander writes the usage text to stderr,
  // so human mode leaves stdout empty (no envelope, no duplicate) instead of
  // painting an error line to stdout — the inverse surface from the block above.
  describe('output contract (human-first for a parse error)', () => {
    it('unknown command at a TTY: usage on stderr, stdout empty (no envelope)', async () => {
      const cap = captureIo(true);
      const code = await main(['bogus'], cap.io);
      expect(code).toBe(2);
      expect(cap.stdout()).toBe(''); // no JSON envelope, no second human line
      expect(cap.stderr()).not.toBe(''); // commander's usage text stands alone
    });

    it('unknown command when piped: JSON envelope on stdout, stderr empty', async () => {
      const cap = captureIo(false);
      const code = await main(['bogus'], cap.io);
      expect(code).toBe(2);
      expect(JSON.parse(cap.stdout()).error.code).toBe('USAGE');
      expect(cap.stderr()).toBe('');
    });
  });

  it('--version prints the version and exits 0', async () => {
    const cap = captureIo();
    const code = await main(['--version'], cap.io);
    expect(code).toBe(0);
    expect(cap.stdout().trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('an invalid --timeout is a USAGE failure (exit 2)', async () => {
    const cap = captureIo();
    const code = await main(['--timeout', 'abc', 'doctor'], cap.io);
    expect(code).toBe(2);
    expect(JSON.parse(cap.stdout()).error.code).toBe('USAGE');
  });

  it('--json suppresses stderr on a TTY for a failing command', async () => {
    const cap = captureIo(true);
    // Deterministic offline failure (unknown command → USAGE), so this exercises
    // --json-on-TTY suppression without invoking any command body.
    const code = await main(['--json', 'bogus'], cap.io);
    expect(code).toBe(2);
    expect(cap.stderr()).toBe('');
    expect(JSON.parse(cap.stdout()).error.code).toBe('USAGE');
  });
});

// Global flags (--json / --base-url / --timeout) must parse in ANY position, not
// just before the subcommand (git-style). Each case drives a real leaf command to
// a dispatcher-level USAGE failure (a bad trailing --timeout, rejected before the
// body runs), which proves the leaf ACCEPTED the trailing flags: the envelope's
// `command` is the leaf itself, not the 'eververb' parse-error envelope an unknown
// option would produce — with no network, filesystem, or command-body behavior.

describe('global flags are position-independent', () => {
  it('trailing --base-url and --timeout are accepted on the leaf (routes to the command)', async () => {
    const cap = captureIo();
    const code = await main(
      ['doctor', '--base-url', 'https://x.example', '--timeout', 'abc'],
      cap.io,
    );
    expect(code).toBe(2);
    const parsed = JSON.parse(cap.stdout());
    expect(parsed.error.code).toBe('USAGE');
    // Unknown options would bail as a parse error with command 'eververb'; routing to
    // 'doctor' proves both trailing flags were consumed by the leaf.
    expect(parsed.command).toBe('doctor');
  });

  it('trailing globals also work on a depth-2 subcommand (wallet show)', async () => {
    const cap = captureIo();
    const code = await main(['wallet', 'show', '--timeout', 'abc'], cap.io);
    expect(code).toBe(2);
    const parsed = JSON.parse(cap.stdout());
    expect(parsed.error.code).toBe('USAGE');
    expect(parsed.command).toBe('wallet.show');
  });

  it('`wallet address` is `wallet show`, and both QR commands accept --no-qr', async () => {
    for (const argv of [
      ['wallet', 'address', '--no-qr', '--timeout', 'abc'],
      ['wallet', 'fund', '--no-qr', '--timeout', 'abc'],
    ]) {
      const cap = captureIo();
      expect(await main(argv, cap.io)).toBe(2);
      const parsed = JSON.parse(cap.stdout());
      expect(parsed.error.code).toBe('USAGE');
      expect(parsed.command).toBe(argv[1] === 'address' ? 'wallet.show' : 'wallet.fund');
    }
  });

  it('`fund` and `balance` are top-level commands with their own flags', async () => {
    for (const [argv, command] of [
      [['fund', '5', '--for', 'X post read', '--price', '0.006', '--timeout', 'abc'], 'fund'],
      [['fund', '--usdc', '--no-wait', '--timeout', 'abc'], 'fund'],
      [['balance', '--wait', '--timeout', 'abc'], 'balance'],
      [['wallet', 'balance', '--wait', '--timeout', 'abc'], 'wallet.balance'],
    ] as const) {
      const cap = captureIo();
      expect(await main([...argv], cap.io)).toBe(2);
      const parsed = JSON.parse(cap.stdout());
      expect(parsed.error.code).toBe('USAGE');
      expect(parsed.command).toBe(command);
    }
  });

  // The root takes --timeout wherever it is placed, so the wait's duration has
  // to pass the global parse: `15m` once failed it as NaN.
  it('`balance --wait --timeout 15m` passes the global parse and reaches the command', async () => {
    const cap = captureIo();
    await main(['balance', '--wait', '--timeout', '15m'], cap.io);
    const parsed = JSON.parse(cap.stdout());
    // The sandbox has no wallet: the body ran, past the flags.
    expect(parsed.command).toBe('balance');
    expect(parsed.error.code).not.toBe('USAGE');
  });

  it('`wallet repair` resolves to wallet.repair, and --insecure-storage parses on repair and create', async () => {
    for (const verb of ['repair', 'create']) {
      const cap = captureIo();
      expect(await main(['wallet', verb, '--insecure-storage', '--timeout', 'abc'], cap.io)).toBe(
        2,
      );
      const parsed = JSON.parse(cap.stdout());
      expect(parsed.error.code).toBe('USAGE');
      // A rejected flag would be an 'eververb' parse error; the leaf's own name
      // proves `--insecure-storage` was accepted there.
      expect(parsed.command).toBe(`wallet.${verb}`);
    }
  });

  it('trailing --json suppresses stderr on a TTY, exactly like leading --json', async () => {
    const lead = captureIo(true);
    await main(['--json', 'doctor', '--timeout', 'abc'], lead.io);
    const trail = captureIo(true);
    await main(['doctor', '--timeout', 'abc', '--json'], trail.io);
    // --json is honored in either position: no stderr decoration on a TTY, and the
    // same USAGE envelope routed to 'doctor'.
    expect(lead.stderr()).toBe('');
    expect(trail.stderr()).toBe('');
    for (const cap of [lead, trail]) {
      const parsed = JSON.parse(cap.stdout());
      expect(parsed.ok).toBe(false);
      expect(parsed.command).toBe('doctor');
      expect(parsed.error.code).toBe('USAGE');
    }
  });
});

// `edit` has nineteen flags, hand-mapped from commander's camelCase options into
// EditArgs. A swapped pair (--provenance landing on methodology) changes nothing
// about whether the command runs, so it needs a check that reads the flag NAME
// back out. Every set-flag rejects an explicit empty value and names itself doing
// it, which happens before any wallet or network work — so the error message is a
// hermetic probe of the mapping, one flag at a time.

describe('the update nudge and `install --refresh`', () => {
  const cachePath = (): string => join(process.env.TENJIN_DATA_DIR!, 'eververb-update-check.json');

  // CI is this file's blanket offline switch and would make every case below
  // pass for the wrong reason, so it is lifted here and the registry is a stub
  // that records whether the nudge reached for it at all.
  let fetched = 0;
  beforeEach(() => {
    process.env.CI = '';
    fetched = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      fetched += 1;
      return new Response(JSON.stringify({ latest: '99.0.0' }), { status: 200 });
    });
  });
  afterEach(async () => {
    process.env.CI = '1';
    vi.restoreAllMocks();
    await rm(cachePath(), { force: true });
  });

  it('writes no update-check cache and asks no registry', async () => {
    const cap = captureIo();
    // The refusal itself is beside the point here (this sandbox has nothing
    // materialized); what matters is that nothing appeared on the way out.
    await main(['install', '--refresh', '--json'], cap.io);
    expect(existsSync(cachePath())).toBe(false);
    expect(fetched).toBe(0);
  });

  it('refuses a Codex refresh as usage, with nothing to bring up to date', async () => {
    const cap = captureIo();
    expect(await main(['install', '--harness', 'codex', '--refresh', '--json'], cap.io)).not.toBe(
      0,
    );
    expect(cap.stdout()).toContain('no refresh');
    expect(existsSync(cachePath())).toBe(false);
  });

  // The other half: without it the case above would pass on a nudge that was
  // already off for some unrelated reason.
  it('still nudges for a command that is not a refresh', async () => {
    const cap = captureIo();
    // `config` resolves `router.*` from the cwd; run it from the sandbox.
    const work = join(sandbox, 'work');
    await mkdir(join(work, '.git'), { recursive: true });
    const prev = process.cwd();
    process.chdir(work);
    try {
      expect(await main(['config', '--json'], cap.io)).toBe(0);
    } finally {
      process.chdir(prev);
    }
    expect(existsSync(cachePath())).toBe(true);
    expect(fetched).toBe(1);
  });
});
