import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureCtx } from '../context-test-utils';
import type { CommandContext } from '../context';
import { withRuntimeLock } from '../lib/lock';
import {
  moveAfterCommand,
  moveDoctorLine,
  MOVED_LINE,
  NPM_MOVED_LINE,
  type MoveSteps,
  readJournal,
  readMarker,
  runEververbMove,
} from './eververb-move';
import { runHookKind } from '../router/hook-command';
import type { HookDeps } from '../router/hooks';
import { DepositsLeft } from './eververb-deposits';
import { movedHookResponse, movedMarkerPath, startNpmMoveFinish } from './eververb-moved';

/**
 * THE MOVE'S ORDER AND ITS UNDO. Every step is a seam here: a fake that does
 * what the step does to a small model of the machine (which of Tenjin and
 * EverVerb is set up, which keychain entries EverVerb has, whether
 * `~/.eververb` exists). After every failure the model must show Tenjin set up
 * and nothing of EverVerb, which is the promise the move makes.
 */

const DAY = 24 * 60 * 60_000;
const T0 = Date.parse('2026-12-13T09:00:00Z');

let home: string;
let dataDir: string;
let everDir: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'eververb-move-'));
  dataDir = join(home, '.tenjin');
  everDir = join(home, '.eververb');
  await mkdir(join(dataDir, 'runtime'), { recursive: true });
  await writeFile(
    join(dataDir, 'runtime', 'state.json'),
    JSON.stringify({ current: { cli: '0.1.0-alpha.39', node: '24.0.0' } }),
  );
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

type Step = keyof MoveSteps;

function machine() {
  const m = {
    tenjin: true,
    eververb: false,
    eververbLauncher: false,
    secrets: new Set<string>(),
    projectFiles: new Set<string>(),
    toolNames: 'tenjin' as 'tenjin' | 'eververb',
    refunded: false,
    calls: [] as Step[],
    /** The step that fails, and whether it fails after doing its part. */
    failAt: undefined as Step | undefined,
    tooNew: null as string | null,
    /** After an npm move: why EverVerb is not set up yet, or null once it is. */
    notReady: '`eververb` is not on PATH yet' as string | null,
  };
  const step =
    <A extends unknown[], R>(name: Step, body: (...a: A) => Promise<R>, partial = false) =>
    async (...a: A): Promise<R> => {
      m.calls.push(name);
      if (m.failAt === name && !partial) throw new Error(`${name} broke`);
      const out = await body(...a);
      if (m.failAt === name) throw new Error(`${name} broke part way`);
      return out;
    };
  const launch = { node: '/n', entry: '/e', version: '1.0.0' };
  const steps: MoveSteps = {
    scopes: step('scopes', async () => ({ claudeUser: true, projects: [], codex: true })),
    latest: step('latest', async () => '1.0.0'),
    tooNew: step('tooNew', async () => m.tooNew),
    preflight: step('preflight', async () => undefined),
    refund: step('refund', async () => void (m.refunded = true)),
    copyData: step(
      'copyData',
      async (_from: string, to: string) => void (await writeFile(join(to, 'wallet.json'), '{}')),
      true,
    ),
    copyProjects: step(
      'copyProjects',
      async (_p, onCreated) => {
        m.projectFiles.add('p/.eververb/config.json');
        await onCreated({ file: 'p/.eververb/config.json' });
      },
      true,
    ),
    copySecrets: step(
      'copySecrets',
      async (_from, _to, onCreated) => {
        m.secrets.add('0xabc');
        await onCreated({ slot: 'wallet', account: '0xabc', store: 'keychain' });
      },
      true,
    ),
    stage: step(
      'stage',
      async (root: string) => {
        await mkdir(root, { recursive: true });
        return launch;
      },
      true,
    ),
    install: step(
      'install',
      async () => {
        m.eververb = true;
        m.eververbLauncher = true;
      },
      true,
    ),
    doctor: step('doctor', async () => undefined),
    removeTenjin: step('removeTenjin', async () => void (m.tenjin = false), true),
    renameTools: step(
      'renameTools',
      async (_p, _b, onWritten) => {
        m.toolNames = 'eververb';
        await onWritten({ path: 'settings.json', backup: 'b', written: 'h' });
      },
      true,
    ),
    removeRetiredSkills: step('removeRetiredSkills', async () => undefined),
    eververbReady: step('eververbReady', async () => m.notReady),
    uninstallEververb: step('uninstallEververb', async () => {
      m.eververb = false;
      return [];
    }),
    removeEververbLaunchers: step('removeEververbLaunchers', async () => {
      m.eververbLauncher = false;
    }),
    removeSecrets: step('removeSecrets', async () => m.secrets.clear()),
    removeProjectCopies: step('removeProjectCopies', async () => m.projectFiles.clear()),
    restoreTools: step('restoreTools', async () => {
      m.toolNames = 'tenjin';
      return [];
    }),
    restoreTenjin: step('restoreTenjin', async () => {
      m.tenjin = true;
      return [];
    }),
  };
  return { m, steps };
}

function setup(o: { isTTY?: boolean; json?: boolean } = {}) {
  const { m, steps } = machine();
  const { ctx, stderr } = captureCtx(dataDir, { isTTY: o.isTTY ?? false, json: o.json ?? false });
  let now = T0;
  const deps = {
    env: {} as NodeJS.ProcessEnv,
    homeDir: home,
    now: () => now,
    steps,
  };
  return {
    m,
    ctx: ctx as CommandContext,
    stderr,
    deps,
    later: (ms: number) => void (now += ms),
  };
}

/** Tenjin set up as it was, and nothing of EverVerb anywhere. */
function expectTenjinOnly(m: ReturnType<typeof machine>['m']) {
  expect(m.tenjin).toBe(true);
  expect(m.eververb).toBe(false);
  expect(m.eververbLauncher).toBe(false);
  expect([...m.secrets]).toEqual([]);
  expect([...m.projectFiles]).toEqual([]);
  expect(m.toolNames).toBe('tenjin');
  expect(existsSync(everDir)).toBe(false);
}

describe('a move that works', () => {
  it('runs every step in order, marks it moved, and never runs again', async () => {
    const { m, ctx, deps } = setup();

    await expect(runEververbMove(ctx, 'background', deps)).resolves.toEqual({ outcome: 'moved' });

    expect(m.calls).toEqual([
      'scopes',
      'latest',
      'tooNew',
      'preflight',
      'refund',
      'copyData',
      'copyProjects',
      'copySecrets',
      'stage',
      'install',
      'doctor',
      'removeTenjin',
      'renameTools',
      // Again, for a deposit an open session made during the move.
      'refund',
      'removeRetiredSkills',
    ]);
    expect(m.tenjin).toBe(false);
    expect(m.eververb).toBe(true);
    expect((await readMarker(dataDir))?.version).toBe('1.0.0');
    expect(await readJournal(dataDir)).toBeNull();

    m.calls.length = 0;
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'already' });
    expect(m.calls).toEqual([]);
  });

  it('says so once, at a terminal, and the hook says so once per open session', async () => {
    const { ctx, deps, stderr } = setup({ isTTY: true });
    await moveAfterCommand(ctx, 'interactive', false, deps);
    await moveAfterCommand(ctx, 'interactive', false, deps);
    expect(stderr().split(MOVED_LINE)).toHaveLength(2);
    // The runtime it ran from is removed: there is no npm package to name.
    expect(stderr()).not.toContain('npm uninstall');

    const event = { session_id: 's1', hook_event_name: 'UserPromptSubmit' };
    await expect(movedHookResponse(dataDir, event)).resolves.toEqual({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: MOVED_LINE },
    });
    await expect(movedHookResponse(dataDir, event)).resolves.toBeNull();
    await expect(
      movedHookResponse(dataDir, { ...event, session_id: 's2' }),
    ).resolves.not.toBeNull();
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(MOVED_LINE);
  });

  it('a session open when it moved routes nothing more, and the agent is told once', async () => {
    const { ctx, deps } = setup();
    await runEververbMove(ctx, 'manual', deps);
    const event = { session_id: 'open', hook_event_name: 'UserPromptSubmit', prompt: 'find x' };
    // Only the data dir: a leg that went past the marker would need the rest and fail.
    const hookDeps = { dataDir } as unknown as HookDeps;
    await expect(runHookKind('prompt', event, hookDeps)).resolves.toEqual({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: MOVED_LINE },
    });
    await expect(runHookKind('prompt', event, hookDeps)).resolves.toBeNull();
  });

  it('a refund still pending after Tenjin is removed keeps the move, and says how much', async () => {
    const { m, ctx, deps, stderr } = setup({ isTTY: true });
    let passes = 0;
    deps.steps.refund = async () => {
      passes += 1;
      if (passes === 2) throw new DepositsLeft('1 subagent refunds are still pending', 1_250_000n);
    };
    await moveAfterCommand(ctx, 'manual', false, deps);
    await moveAfterCommand(ctx, 'manual', false, deps);
    expect(m.eververb).toBe(true);
    expect(m.tenjin).toBe(false);
    // Not retried: the second command finds the move done.
    expect(passes).toBe(2);
    // Told once, with the amount, beside the move's own line.
    expect(stderr().split('A refund of $1.25 from the move is not confirmed yet.')).toHaveLength(2);
    expect(stderr().split(MOVED_LINE)).toHaveLength(2);
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(
      `${MOVED_LINE} A refund from the move is not confirmed yet: 1 subagent refunds are still pending`,
    );
  });

  it('a removed skill that will not go is no reason to undo the move', async () => {
    const { m, ctx, deps } = setup();
    m.failAt = 'removeRetiredSkills';
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'moved' });
  });
});

describe('each failure point leaves Tenjin working and nothing of EverVerb active', () => {
  it.each<Step>([
    'scopes',
    'latest',
    'preflight',
    'refund',
    'copyData',
    'copyProjects',
    'copySecrets',
    'stage',
    'install',
    'doctor',
    'removeTenjin',
    'renameTools',
  ])('%s', async (failAt) => {
    const { m, ctx, deps } = setup();
    m.failAt = failAt;

    const result = await runEververbMove(ctx, 'manual', deps);

    expect(result.outcome).toBe('failed');
    expect(result.reason).toMatch(/broke/);
    expectTenjinOnly(m);
    expect(await readMarker(dataDir)).toBeNull();
    const journal = await readJournal(dataDir);
    expect(journal).toMatchObject({ outcome: 'failed', created: {} });
    // Doctor names it, and says Tenjin keeps working.
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(
      /the move failed .*broke.*Tenjin keeps working/,
    );
  });

  it('refunds nothing when the release fails its provenance check', async () => {
    const { m, ctx, deps } = setup();
    m.failAt = 'preflight';
    await runEververbMove(ctx, 'manual', deps);
    expect(m.refunded).toBe(false);
  });

  it('keeps EverVerb as it is when Tenjin cannot be set up again, so one of them works', async () => {
    const { m, ctx, deps } = setup();
    m.failAt = 'renameTools';
    deps.steps.restoreTenjin = async () => ['claude: install failed'];

    const result = await runEververbMove(ctx, 'manual', deps);

    expect(result.reason).toMatch(/Not undone: setting Tenjin up again: claude: install failed/);
    expect(m.eververb).toBe(true);
    expect(existsSync(everDir)).toBe(true);
    // Kept on record: the next attempt undoes it first.
    expect((await readJournal(dataDir))?.created.tenjinRemoved).toBeDefined();

    deps.steps.restoreTenjin = async () => {
      m.tenjin = true;
      return [];
    };
    m.failAt = undefined;
    m.calls.length = 0;
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'moved' });
    expect(m.calls.slice(0, 2)).toEqual(['restoreTools', 'uninstallEververb']);
  });

  it('undoes an attempt that was killed part way before it tries again', async () => {
    const { m, ctx, deps } = setup();
    // Killed after EverVerb's install: the journal still says running.
    await mkdir(join(everDir, 'runtime'), { recursive: true });
    await mkdir(join(dataDir, 'eververb-move'), { recursive: true });
    const scopes = { claudeUser: true, projects: [], codex: true };
    await writeFile(
      join(dataDir, 'eververb-move', 'journal.json'),
      JSON.stringify({
        v: 1,
        attemptedAt: T0 - 60_000,
        outcome: 'running',
        created: {
          dir: true,
          secrets: [{ slot: 'wallet', account: '0xabc', store: 'keychain' }],
          eververb: { scopes, launch: { node: '/n', entry: '/e', version: '1.0.0' } },
        },
      }),
    );
    m.eververb = true;
    m.eververbLauncher = true;
    m.secrets.add('0xabc');

    await expect(runEververbMove(ctx, 'interactive', deps)).resolves.toEqual({ outcome: 'moved' });

    expect(m.calls.slice(0, 4)).toEqual([
      'uninstallEververb',
      'removeEververbLaunchers',
      'removeSecrets',
      'scopes',
    ]);
  });
});

describe('when the move runs', () => {
  it("a live attempt keeps its lock past the runtime lock's 10 minutes", async () => {
    const { m, ctx, deps } = setup();
    // An attempt still installing, 11 minutes in.
    const lock = join(dataDir, 'eververb-move', '.lock');
    await mkdir(lock, { recursive: true });
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date(Date.now() - 11 * 60_000).toISOString(),
      }),
    );
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'busy' });
    expect(m.calls).toEqual([]);
  });

  it('lets one process move at a time', async () => {
    const { ctx, deps } = setup();
    let release!: () => void;
    const held = withRuntimeLock(
      join(dataDir, 'eververb-move'),
      () => new Promise<void>((r) => (release = r)),
      { lockWaitMs: 0 },
    );
    await new Promise((r) => setImmediate(r));
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'busy' });
    release();
    await held;
  });

  it('after a failure, waits a day before the background or an interactive command tries again', async () => {
    const { m, ctx, deps, later } = setup();
    m.failAt = 'install';
    await runEververbMove(ctx, 'background', deps);
    m.failAt = undefined;
    m.calls.length = 0;

    later(DAY - 60_000);
    expect((await runEververbMove(ctx, 'background', deps)).outcome).toBe('waiting');
    expect((await runEververbMove(ctx, 'interactive', deps)).outcome).toBe('waiting');
    expect(m.calls).toEqual([]);

    later(60_000);
    expect((await runEververbMove(ctx, 'interactive', deps)).outcome).toBe('moved');
  });

  it('`tenjin update` run by hand does not wait', async () => {
    const { m, ctx, deps } = setup();
    m.failAt = 'install';
    await runEververbMove(ctx, 'interactive', deps);
    m.failAt = undefined;
    expect((await runEververbMove(ctx, 'manual', deps)).outcome).toBe('moved');
  });

  it('in the background, waits for a release a day old; a command does not', async () => {
    const { m, ctx, deps } = setup();
    m.tooNew = 'eververb 1.0.0 was published under 24 hours ago';

    await expect(runEververbMove(ctx, 'background', deps)).resolves.toEqual({
      outcome: 'waiting',
      reason: m.tooNew,
    });
    expect(m.refunded).toBe(false);
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(/the move waits \(eververb 1.0.0/);

    m.calls.length = 0;
    expect((await runEververbMove(ctx, 'interactive', deps)).outcome).toBe('moved');
    expect(m.calls).not.toContain('tooNew');
  });
});

describe('installs that do not move by themselves', () => {
  it('never moves with updates off, and doctor says how to turn them on', async () => {
    const { m, ctx, deps } = setup();
    await writeFile(join(dataDir, 'config.json'), JSON.stringify({ update: { mode: 'off' } }));
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'off' });
    expect(m.calls).toEqual([]);
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(/updates are off here/);
  });

  it('skips a data folder of its own, and names the variable that lets it move', async () => {
    const { m, deps } = setup();
    const own = join(home, 'elsewhere');
    await mkdir(join(own, 'runtime'), { recursive: true });
    await writeFile(
      join(own, 'runtime', 'state.json'),
      JSON.stringify({ current: { cli: '0.1.0-alpha.39', node: '24.0.0' } }),
    );
    const { ctx } = captureCtx(own);
    const result = await runEververbMove(ctx, 'manual', deps);
    expect(result.outcome).toBe('blocked');
    expect(result.reason).toMatch(/TENJIN_DATA_DIR .*Set EVERVERB_DATA_DIR/);
    // Never a command that makes a new wallet.
    expect(result.reason).not.toMatch(/eververb install/);
    expect(m.calls).toEqual([]);

    // Named, the move is unambiguous: it runs, into that folder.
    const named = join(home, 'ever-own');
    const env = { EVERVERB_DATA_DIR: named };
    await expect(runEververbMove(ctx, 'manual', { ...deps, env })).resolves.toEqual({
      outcome: 'moved',
    });
    expect(existsSync(join(named, 'wallet.json'))).toBe(true);
    expect(existsSync(everDir)).toBe(false);
  });

  it("refuses an EVERVERB_DATA_DIR that names Tenjin's own folder", async () => {
    const { m, ctx, deps } = setup();
    const env = { EVERVERB_DATA_DIR: dataDir };
    expect((await runEververbMove(ctx, 'manual', { ...deps, env })).reason).toMatch(
      /names Tenjin's own data folder/,
    );
    expect(m.calls).toEqual([]);
  });

  it.each([[{ TENJIN_WALLET_PASSPHRASE: 'p' }, /EVERVERB_WALLET_PASSPHRASE/]])(
    'skips when the environment would not carry over: %j',
    async (env, reason) => {
      const { m, ctx, deps } = setup();
      const result = await runEververbMove(ctx, 'manual', { ...deps, env });
      expect(result.outcome).toBe('blocked');
      expect(result.reason).toMatch(reason);
      expect(m.calls).toEqual([]);
    },
  );

  it('moves when the environment names the same value for EverVerb', async () => {
    const { ctx, deps } = setup();
    const env = { TENJIN_WALLET_PASSPHRASE: 'p', EVERVERB_WALLET_PASSPHRASE: 'p' };
    expect((await runEververbMove(ctx, 'manual', { ...deps, env })).outcome).toBe('moved');
  });
});

describe("an install with no runtime of its own (npm's global install)", () => {
  beforeEach(async () => {
    await rm(join(dataDir, 'runtime'), { recursive: true });
  });

  it('copies its data and keychain entries, and leaves Tenjin working until EverVerb is set up', async () => {
    const { m, ctx, deps, stderr } = setup({ isTTY: true });

    await moveAfterCommand(ctx, 'interactive', false, deps);
    await moveAfterCommand(ctx, 'interactive', false, deps);

    expect(m.calls).toEqual(['scopes', 'refund', 'copyData', 'copyProjects', 'copySecrets']);
    expect(existsSync(join(everDir, 'wallet.json'))).toBe(true);
    expect([...m.secrets]).toEqual(['0xabc']);
    expect(m.tenjin).toBe(true);
    expect(m.toolNames).toBe('tenjin');
    expect((await readMarker(dataDir))?.kind).toBe('npm');
    expect(stderr().split(NPM_MOVED_LINE)).toHaveLength(2);
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(NPM_MOVED_LINE);
  });

  it('its hooks keep routing: an open session is not told it moved', async () => {
    const { ctx, deps } = setup();
    await runEververbMove(ctx, 'manual', deps);
    const event = { session_id: 'open', hook_event_name: 'UserPromptSubmit', prompt: 'find x' };
    // The clock throws inside the routing dispatch: reaching it is the proof.
    const hookDeps = {
      dataDir,
      env: { PATH: '' },
      homeDir: home,
      now: () => {
        throw new Error('routed');
      },
    } as unknown as HookDeps;
    await expect(runHookKind('prompt', event, hookDeps)).rejects.toThrow('routed');
  });

  it('finishes once EverVerb is set up: refunds, removes Tenjin, keeps the wallet, marks it done', async () => {
    const { m, ctx, deps, stderr } = setup({ isTTY: true });
    await runEververbMove(ctx, 'manual', deps);
    m.calls.length = 0;

    m.notReady = "EverVerb's doctor does not pass yet: `doctor --json --harness` exited 1";
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toMatchObject({
      outcome: 'waiting',
      reason: m.notReady,
    });
    expect(m.calls).toEqual(['scopes', 'eververbReady']);
    expect(m.tenjin).toBe(true);
    expect((await readMarker(dataDir))?.kind).toBe('npm');

    m.notReady = null;
    m.calls.length = 0;
    await moveAfterCommand(ctx, 'manual', false, deps);
    expect(m.calls).toEqual([
      'scopes',
      'eververbReady',
      'refund',
      'removeTenjin',
      'renameTools',
      'removeRetiredSkills',
    ]);
    expect(m.tenjin).toBe(false);
    expect(m.toolNames).toBe('eververb');
    expect(m.refunded).toBe(true);
    // The wallet stays where it was, as the backup.
    expect([...m.secrets]).toEqual(['0xabc']);
    expect((await readMarker(dataDir))?.kind).toBe('done');
    expect(
      stderr().split(
        `${MOVED_LINE} You can remove the old package with \`npm uninstall -g tenjin-cli\`.`,
      ),
    ).toHaveLength(2);
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(MOVED_LINE);
    // Done: nothing runs again.
    m.calls.length = 0;
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'already' });
    expect(m.calls).toEqual([]);
  });

  it('a removal that fails puts the tool names back, keeps Tenjin, and tries again next run', async () => {
    const { m, ctx, deps } = setup();
    await runEververbMove(ctx, 'manual', deps);
    m.notReady = null;
    m.failAt = 'renameTools';
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toMatchObject({
      outcome: 'failed',
    });
    expect(m.toolNames).toBe('tenjin');
    expect((await readMarker(dataDir))?.kind).toBe('npm');
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(
      /removing Tenjin failed: renameTools broke/,
    );
    m.failAt = undefined;
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'moved' });
    expect((await readMarker(dataDir))?.kind).toBe('done');
    expect((await readMarker(dataDir))?.finishFailed).toBeUndefined();
  });

  it('a routing leg starts the finish only once EverVerb is on PATH and Claude Code records its plugin', async () => {
    const { ctx, deps } = setup();
    await runEververbMove(ctx, 'manual', deps);
    const bin = join(home, 'bin');
    const config = join(home, 'claude');
    await mkdir(bin);
    await mkdir(join(config, 'plugins'), { recursive: true });
    const env = { PATH: bin, CLAUDE_CONFIG_DIR: config };
    const started: string[][] = [];
    const spawnImpl = ((cmd: string, args: string[]) => {
      started.push([cmd, ...args]);
      return { on: () => undefined, unref: () => undefined };
    }) as unknown as typeof import('node:child_process').spawn;
    const plugins = (ids: string[]) =>
      writeFile(
        join(config, 'plugins', 'installed_plugins.json'),
        JSON.stringify({ plugins: Object.fromEntries(ids.map((id) => [id, [{ scope: 'user' }]])) }),
      );
    const leg = (now: number) =>
      startNpmMoveFinish(dataDir, env, home, { now, spawnImpl, entry: '/tenjin.js' });

    await plugins(['tenjin@tenjin']);
    expect(leg(T0)).toBe(false);
    await writeFile(join(bin, 'eververb'), '#!/bin/sh\n');
    await chmod(join(bin, 'eververb'), 0o755);
    expect(leg(T0)).toBe(false);
    await plugins(['tenjin@tenjin', 'eververb@eververb-cli']);
    expect(leg(T0)).toBe(true);
    expect(leg(T0 + 1000)).toBe(false);
    expect(leg(T0 + 60 * 60_000)).toBe(true);
    expect(started).toEqual([
      [process.execPath, '/tenjin.js', 'update', '--background'],
      [process.execPath, '/tenjin.js', 'update', '--background'],
    ]);
  });

  it('a retry after Tenjin is removed still renames the rules of every project Tenjin had', async () => {
    const { m, ctx, deps } = setup();
    // Tenjin's records name the project only while Tenjin is set up, as uninstall leaves them.
    deps.steps.scopes = async () => ({
      claudeUser: true,
      projects: m.tenjin ? ['/p/one'] : [],
      codex: false,
    });
    await runEververbMove(ctx, 'manual', deps);
    m.notReady = null;
    const renamed: string[][] = [];
    let unreadable = true;
    deps.steps.renameTools = async (projects) => {
      renamed.push([...projects]);
      if (unreadable) throw new Error('/p/one/.claude/settings.json cannot be read');
      m.toolNames = 'eververb';
    };

    expect((await runEververbMove(ctx, 'manual', deps)).outcome).toBe('failed');
    expect(m.tenjin).toBe(false);
    unreadable = false;
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'moved' });

    expect(renamed).toEqual([['/p/one'], ['/p/one']]);
    expect(m.toolNames).toBe('eververb');
  });

  it('a command asks only once EverVerb is on PATH, and at most hourly', async () => {
    const { m, ctx, deps, later } = setup();
    await runEververbMove(ctx, 'manual', deps);
    m.calls.length = 0;
    const bin = join(home, 'bin');
    await mkdir(bin);
    deps.env = { PATH: bin };
    await runEververbMove(ctx, 'interactive', deps);
    expect(m.calls).toEqual([]);

    await writeFile(join(bin, 'eververb'), '#!/bin/sh\n');
    await chmod(join(bin, 'eververb'), 0o755);
    await runEververbMove(ctx, 'interactive', deps);
    await runEververbMove(ctx, 'interactive', deps);
    expect(m.calls).toEqual(['scopes', 'eververbReady']);
    later(60 * 60_000);
    await runEververbMove(ctx, 'interactive', deps);
    expect(m.calls).toEqual(['scopes', 'eververbReady', 'scopes', 'eververbReady']);
  });

  it.each<Step>(['refund', 'copyData', 'copyProjects', 'copySecrets'])(
    'a failure at %s takes back what it copied and leaves Tenjin as it was',
    async (failAt) => {
      const { m, ctx, deps } = setup();
      m.failAt = failAt;
      const result = await runEververbMove(ctx, 'manual', deps);
      expect(result.outcome).toBe('failed');
      expectTenjinOnly(m);
      expect(existsSync(movedMarkerPath(dataDir))).toBe(false);
      expect(await readJournal(dataDir)).toMatchObject({ outcome: 'failed', created: {} });
    },
  );

  it('never touches an EverVerb that is already set up', async () => {
    const { m, ctx, deps } = setup();
    await mkdir(everDir);
    await writeFile(join(everDir, 'wallet.json'), 'theirs');
    expect((await runEververbMove(ctx, 'manual', deps)).reason).toMatch(/already set up/);
    expect(m.calls).toEqual([]);
    expect(await readFile(join(everDir, 'wallet.json'), 'utf8')).toBe('theirs');
  });

  it('stays quiet in CI, and for a person who opted out of updates', async () => {
    const { m, ctx, deps } = setup();
    expect(
      (await runEververbMove(ctx, 'background', { ...deps, env: { CI: 'true' } })).outcome,
    ).toBe('blocked');
    const optOut = { TENJIN_NO_UPDATE_CHECK: '1' };
    expect((await runEververbMove(ctx, 'interactive', { ...deps, env: optOut })).outcome).toBe(
      'blocked',
    );
    expect(m.calls).toEqual([]);
    expect(await moveDoctorLine(dataDir, optOut, home)).toMatch(/Run `tenjin update` to move it/);
  });
});
