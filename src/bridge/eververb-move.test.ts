import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureCtx } from '../context-test-utils';
import type { CommandContext } from '../context';
import { TLS_OFF } from '../lib/auto-update';
import { withRuntimeLock } from '../lib/lock';
import { runHookKind } from '../router/hook-command';
import type { HookDeps } from '../router/hooks';
import { eververbRegistry } from './bridge-test-utils';
import { installEververb, stageEververb } from './eververb-install';
import {
  moveAfterCommand,
  moveByHand,
  moveDoctorLine,
  MOVED_LINE,
  MOVING_LINE,
  type MoveSteps,
  readAttempt,
  readMarker,
  runEververbMove,
} from './eververb-move';
import { movedHookResponse, movesAfter } from './eververb-moved';

/**
 * THE MOVE: `eververb install`, run once its provenance check passes, under a
 * lock, when nothing blocks it. Every step is a seam here; the provenance
 * test runs the real stage against a fake registry.
 */

const DAY = 24 * 60 * 60_000;
const T0 = Date.parse('2026-12-13T09:00:00Z');
const POSIX = process.platform !== 'win32';

let home: string;
let dataDir: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'eververb-move-'));
  dataDir = join(home, '.tenjin');
  // Tenjin's runtime, and its plugin at user scope as Claude Code records it.
  await mkdir(join(dataDir, 'runtime'), { recursive: true });
  await writeFile(
    join(dataDir, 'runtime', 'state.json'),
    JSON.stringify({ current: { cli: '0.1.0-alpha.39', node: '24.0.0' } }),
  );
  await mkdir(join(home, '.claude', 'plugins'), { recursive: true });
  await writeFile(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'tenjin@tenjin': [{ scope: 'user' }] } }),
  );
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const stageDir = () => join(dataDir, 'eververb-move', 'stage');

function setup(o: { isTTY?: boolean } = {}) {
  const m = {
    calls: [] as (keyof MoveSteps)[],
    failAt: undefined as keyof MoveSteps | undefined,
    tooNew: null as string | null,
    /** Runs as `eververb install` does. */
    onInstall: () => undefined as void,
  };
  const step =
    <A extends unknown[], R>(name: keyof MoveSteps, body: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      m.calls.push(name);
      if (m.failAt === name) throw new Error(`${name} broke`);
      return body(...a);
    };
  const steps: MoveSteps = {
    latest: step('latest', async () => '1.0.0'),
    tooNew: step('tooNew', async () => m.tooNew),
    stage: step('stage', async (root: string) => {
      await mkdir(root, { recursive: true });
      return { node: '/node', entry: join(root, 'dist', 'index.js'), version: '1.0.0' };
    }),
    install: step('install', async () => m.onInstall()),
  };
  const { ctx, stderr } = captureCtx(dataDir, { isTTY: o.isTTY ?? false, json: false });
  let now = T0;
  const deps = { env: {} as NodeJS.ProcessEnv, homeDir: home, now: () => now, steps };
  return {
    m,
    ctx: ctx as CommandContext,
    stderr,
    deps,
    later: (ms: number) => void (now += ms),
  };
}

describe('a move that works', () => {
  it('runs `eververb install`, marks it moved, and never runs again', async () => {
    const { m, ctx, deps } = setup();

    await expect(runEververbMove(ctx, 'background', deps)).resolves.toEqual({ outcome: 'moved' });

    expect(m.calls).toEqual(['latest', 'tooNew', 'stage', 'install']);
    expect((await readMarker(dataDir))?.version).toBe('1.0.0');
    expect(await readAttempt(dataDir)).toBeNull();
    expect(existsSync(stageDir())).toBe(false);

    m.calls.length = 0;
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'already' });
    expect(m.calls).toEqual([]);
  });

  it('at a terminal, says it starts before the install runs, and that it moved, once', async () => {
    const { m, ctx, deps, stderr } = setup({ isTTY: true });
    let atInstall = '';
    m.onInstall = () => void (atInstall = stderr());

    await moveAfterCommand(ctx, false, deps);
    await moveAfterCommand(ctx, false, deps);

    expect(atInstall).toContain(MOVING_LINE);
    expect(atInstall).not.toContain(MOVED_LINE);
    expect(stderr().split(MOVING_LINE)).toHaveLength(2);
    expect(stderr().split(MOVED_LINE)).toHaveLength(2);
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(MOVED_LINE);
  });

  it('`tenjin update` by hand moves at a terminal or not; only a terminal sees it start', async () => {
    for (const isTTY of [false, true]) {
      const { ctx, deps, stderr } = setup({ isTTY });
      await expect(moveByHand(ctx, deps)).resolves.toEqual({ moved: true, line: MOVED_LINE });
      expect(stderr().includes(MOVING_LINE)).toBe(isTTY);
      await rm(join(dataDir, 'eververb-move'), { recursive: true });
    }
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
    await expect(
      movedHookResponse(dataDir, { ...event, session_id: 'other' }),
    ).resolves.not.toBeNull();
  });

  it('a swap that set EverVerb up and then failed leaves Tenjin routing nothing, and tries again', async () => {
    const { m, ctx, deps } = setup();
    // `eververb install` records EverVerb's hosts once it is set up, then fails removing Tenjin.
    m.onInstall = () => {
      writeFileSync(join(dataDir, 'eververb-installed-hosts.json'), '{"hosts":["claude"]}');
      throw new Error("Tenjin's plugin could not be removed");
    };
    expect((await runEververbMove(ctx, 'manual', deps)).outcome).toBe('failed');
    expect(await readMarker(dataDir)).toBeNull();

    const event = { session_id: 'open', hook_event_name: 'UserPromptSubmit', prompt: 'find x' };
    // Only the data dir: a leg that routed would need the rest and fail.
    await expect(runHookKind('prompt', event, { dataDir } as unknown as HookDeps)).resolves.toEqual(
      {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: MOVED_LINE },
      },
    );
  });
});

describe.skipIf(!POSIX)("EverVerb's provenance", () => {
  /** An `eververb` tarball as its release publishes it. */
  function tarball(version: string): Buffer {
    const dir = mkdtempSync(join(home, 'tgz-'));
    mkdirSync(join(dir, 'package', 'dist'), { recursive: true });
    writeFileSync(
      join(dir, 'package', 'package.json'),
      JSON.stringify({ name: 'eververb', version }),
    );
    writeFileSync(join(dir, 'package', 'dist', 'index.js'), '// eververb');
    return execFileSync('tar', ['-czf', '-', '-C', dir, 'package']);
  }

  function withRegistry(noAttestations: boolean) {
    const s = setup({ isTTY: true });
    const fetchImpl = eververbRegistry({
      version: '1.0.0',
      tarball: tarball('1.0.0'),
      publishedAt: '2026-12-01T09:00:00.000Z',
      noAttestations,
    });
    s.deps.steps.stage = (root, version) => stageEververb(root, version, { fetchImpl });
    let installed: { entry: string; body: string } | undefined;
    s.deps.steps.install = async (launch) => {
      installed = { entry: launch.entry, body: readFileSync(launch.entry, 'utf8') };
    };
    return { ...s, fetchImpl, installed: () => installed };
  }

  it('runs `eververb install` from the release once its provenance check passes', async () => {
    const { ctx, deps, installed } = withRegistry(false);
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'moved' });
    expect(installed()?.body).toBe('// eververb');
    expect(installed()?.entry.startsWith(stageDir())).toBe(true);
  });

  it('refuses an eververb that carries no attestations: nothing is downloaded or installed', async () => {
    const { ctx, deps, fetchImpl, installed } = withRegistry(true);

    const { line } = await moveByHand(ctx, deps);

    expect(installed()).toBeUndefined();
    expect(fetchImpl.urls.some((u) => u.endsWith('.tgz'))).toBe(false);
    expect(await readMarker(dataDir)).toBeNull();
    expect(await readAttempt(dataDir)).toMatchObject({
      outcome: 'failed',
      reason: expect.stringMatching(/^eververb 1\.0\.0 has no valid build provenance/),
    });
    expect(line).toMatch(/^Tenjin did not move to EverVerb: eververb 1\.0\.0 has no valid/);
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(
      /^EverVerb: the move failed at 2026-12-13 09:00 UTC: eververb 1\.0\.0 has no valid .*\. Tenjin keeps working/,
    );
  });
});

describe('a failed `eververb install`', () => {
  it('is told by its JSON result: the error and its fix, whole, not the raw output', async () => {
    const { ctx, deps } = setup();
    // With no terminal, EverVerb prints its result as JSON, after its own notices.
    const message = `Tenjin was not fully replaced: Tenjin's plugin could not be removed from Claude Code (user scope) (claude plugin uninstall: ${'x'.repeat(250)}). EverVerb is set up beside it, and your permission rules name both.`;
    const fix = 'Run `eververb install` again.';
    const result = {
      schemaVersion: 1,
      command: 'install',
      ok: false,
      error: { code: 'REFUSED', message, fix },
    };
    const script = join(home, 'eververb.js');
    await writeFile(
      script,
      `process.stderr.write('Wrote ~/.claude/settings.json\\n');
process.stdout.write(${JSON.stringify(`${JSON.stringify(result, null, 2)}\n`)});
process.exitCode = 3;`,
    );
    deps.steps.install = () =>
      installEververb({ node: process.execPath, entry: script, version: '1.0.0' }, home);

    const { line } = await moveByHand(ctx, deps);

    const reason = `\`eververb install\` failed: ${message} ${fix}`;
    expect(line).toBe(
      `Tenjin did not move to EverVerb: ${reason} \`tenjin doctor\` shows this until it moves.`,
    );
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(
      `EverVerb: the move failed at 2026-12-13 09:00 UTC: ${reason} Tenjin keeps working and tries again a day later.`,
    );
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
    const { m, ctx, deps } = setup();
    let release!: () => void;
    const held = withRuntimeLock(
      join(dataDir, 'eververb-move'),
      () => new Promise<void>((r) => (release = r)),
      { lockWaitMs: 0 },
    );
    await new Promise((r) => setImmediate(r));
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'busy' });
    expect(m.calls).toEqual([]);
    release();
    await held;
  });

  it('after a failure, waits a day before the background or a command tries again, and says nothing meanwhile', async () => {
    const { m, ctx, deps, later, stderr } = setup({ isTTY: true });
    m.failAt = 'install';
    await runEververbMove(ctx, 'background', deps);
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(
      /the move failed at .*: install broke\. Tenjin keeps working and tries again a day later\.$/,
    );
    m.failAt = undefined;
    m.calls.length = 0;

    later(DAY - 60_000);
    expect((await runEververbMove(ctx, 'background', deps)).outcome).toBe('waiting');
    await moveAfterCommand(ctx, false, deps);
    expect(m.calls).toEqual([]);
    expect(stderr()).toBe('');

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

  it('on every trigger, waits for a release a day old, and `tenjin update` says why', async () => {
    const { m, ctx, deps } = setup();
    m.tooNew = 'eververb 1.0.0 was published under 24 hours ago';

    for (const trigger of ['background', 'interactive', 'manual'] as const) {
      await rm(join(dataDir, 'eververb-move'), { recursive: true, force: true });
      await expect(runEververbMove(ctx, trigger, deps)).resolves.toEqual({
        outcome: 'waiting',
        reason: m.tooNew,
      });
    }
    expect(m.calls).not.toContain('install');
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(/the move waits \(eververb 1.0.0/);
    expect((await moveByHand(ctx, deps)).line).toBe(
      `Tenjin did not move to EverVerb: ${m.tooNew}. \`tenjin doctor\` shows this until it moves.`,
    );
  });
});

describe('installs that do not move by themselves', () => {
  it('with `update.mode nudge`, moves only for `tenjin update` run by hand, and doctor says so', async () => {
    const { m, ctx, deps } = setup();
    await writeFile(join(dataDir, 'config.json'), JSON.stringify({ update: { mode: 'nudge' } }));
    expect((await runEververbMove(ctx, 'interactive', deps)).outcome).toBe('off');
    expect((await runEververbMove(ctx, 'background', deps)).outcome).toBe('off');
    expect(m.calls).toEqual([]);
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(
      /`update.mode nudge` keeps this install from moving by itself\. Run `tenjin update` to move it\.$/,
    );
    expect((await runEververbMove(ctx, 'manual', deps)).outcome).toBe('moved');
  });

  it('doctor shows a failed `tenjin update` before the nudge and opt-out lines', async () => {
    const { m, ctx, deps } = setup();
    await writeFile(join(dataDir, 'config.json'), JSON.stringify({ update: { mode: 'nudge' } }));
    m.failAt = 'install';
    expect((await runEververbMove(ctx, 'manual', deps)).outcome).toBe('failed');

    const failed =
      'EverVerb: the move failed at 2026-12-13 09:00 UTC: install broke. Tenjin keeps working; run `tenjin update` to try again.';
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(failed);
    await rm(join(dataDir, 'config.json'));
    expect(await moveDoctorLine(dataDir, { TENJIN_NO_UPDATE_CHECK: '1' }, home)).toBe(failed);
  });

  it('`tenjin update` moves by itself, so no command tries the move after it', () => {
    for (const command of ['update', 'install', 'uninstall', 'doctor']) {
      expect(movesAfter(command)).toBe(false);
    }
    expect(movesAfter('balance')).toBe(true);
  });

  it('never moves with updates off, and doctor says how to turn them on', async () => {
    const { m, ctx, deps } = setup();
    await writeFile(join(dataDir, 'config.json'), JSON.stringify({ update: { mode: 'off' } }));
    await expect(runEververbMove(ctx, 'manual', deps)).resolves.toEqual({ outcome: 'off' });
    expect(m.calls).toEqual([]);
    expect(await moveDoctorLine(dataDir, {}, home)).toMatch(/updates are off here/);
  });

  it('reads `update.mode` as the background update does: a bad file is never consent', async () => {
    const { m, ctx, deps } = setup();
    // `off` beside another key the config schema refuses, and a file that does not parse.
    for (const text of [
      JSON.stringify({ update: { mode: 'off' }, router: { enabled: 'nope' } }),
      '{not json',
    ]) {
      await writeFile(join(dataDir, 'config.json'), text);
      for (const trigger of ['interactive', 'manual'] as const) {
        await expect(runEververbMove(ctx, trigger, deps)).resolves.toEqual({ outcome: 'off' });
      }
    }
    expect(m.calls).toEqual([]);
  });

  it.each([
    [
      'with no runtime',
      () => rm(join(dataDir, 'runtime'), { recursive: true }),
      'Tenjin has no runtime here. Run `tenjin install`; the move follows.',
    ],
    [
      'set up for no agent',
      () => rm(join(home, '.claude', 'plugins', 'installed_plugins.json')),
      'Tenjin is not set up for any agent here.',
    ],
  ])('never moves %s, and `tenjin update` and doctor say why', async (_, arrange, reason) => {
    const { m, ctx, deps } = setup();
    await arrange();

    const { line } = await moveByHand(ctx, deps);

    expect(m.calls).toEqual([]);
    expect(line).toBe(
      `Tenjin did not move to EverVerb: ${reason} \`tenjin doctor\` shows this until it moves.`,
    );
    expect(await moveDoctorLine(dataDir, {}, home)).toBe(
      `EverVerb: this install does not move by itself. ${reason}`,
    );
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

  it('never moves by itself with TLS certificate checks off, but `tenjin update` still does', async () => {
    const { m, ctx, deps } = setup();
    const tlsOff = { ...deps, env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } };

    await expect(runEververbMove(ctx, 'interactive', tlsOff)).resolves.toEqual({
      outcome: 'blocked',
      reason: TLS_OFF,
    });
    expect(m.calls).toEqual([]);

    await expect(runEververbMove(ctx, 'manual', tlsOff)).resolves.toEqual({ outcome: 'moved' });
    expect(m.calls).toContain('install');
  });
});
