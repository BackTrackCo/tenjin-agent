import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UpdateSpawn } from '../commands/update';
import type { CliError } from '../lib/errors';
import { eververbRegistry } from './bridge-test-utils';
import {
  eververbReady,
  installEververb,
  removeEververbLaunchers,
  stageEververb,
  uninstallEververb,
} from './eververb-install';

const POSIX = process.platform !== 'win32';
const NODE = '24.0.0';
const KEY = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'eververb-install-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** An `eververb` tarball as its release publishes it, pinned through `pinField`. */
function tarball(version: string, o: { name?: string; pinField?: string } = {}): Buffer {
  const dir = mkdtempSync(join(home, 'tgz-'));
  mkdirSync(join(dir, 'package', 'dist'), { recursive: true });
  const pin = { node: { version: NODE, sha256: { [KEY]: 'a'.repeat(64) } } };
  writeFileSync(
    join(dir, 'package', 'package.json'),
    JSON.stringify({ name: o.name ?? 'eververb', version, [o.pinField ?? 'eververbRuntime']: pin }),
  );
  writeFileSync(join(dir, 'package', 'dist', 'index.js'), '//');
  return execFileSync('tar', ['-czf', '-', '-C', dir, 'package']);
}

/** Tenjin's runtime, holding a checked Node of the pinned version: the move reuses it. */
async function tenjinRoot(): Promise<string> {
  const root = join(home, '.tenjin', 'runtime');
  const dir = join(root, 'node', NODE);
  await mkdir(join(dir, 'bin'), { recursive: true });
  await writeFile(join(dir, 'bin', 'node'), `#!/bin/sh\necho v${NODE}\n`);
  await chmod(join(dir, 'bin', 'node'), 0o755);
  await writeFile(join(dir, '.complete'), JSON.stringify({ version: NODE }));
  return root;
}

const PUBLISHED = '2026-12-12T09:00:00.000Z';

describe.skipIf(!POSIX)("EverVerb's runtime", () => {
  it('is placed only from a release whose provenance names EverVerb’s release workflow', async () => {
    const v = '1.0.0';
    const fetchImpl = eververbRegistry({ version: v, tarball: tarball(v), publishedAt: PUBLISHED });
    const root = join(home, '.eververb', 'runtime');

    const launch = await stageEververb(root, await tenjinRoot(), v, { fetchImpl });

    expect(launch.version).toBe(v);
    expect(readFileSync(launch.entry, 'utf8')).toContain('//');
    expect(launch.node).toBe(join(root, 'node', NODE, 'bin', 'node'));
    // Tenjin's checked Node was reused: nothing was asked of nodejs.org.
    expect(fetchImpl.urls.some((u) => u.includes('nodejs.org'))).toBe(false);
  });

  it.each([
    ['Tenjin’s repository', { repository: 'https://github.com/BackTrackCo/tenjin-agent' }],
    ['another workflow', { path: '.github/workflows/ci.yml' }],
    ['another branch', { ref: 'refs/heads/x' }],
  ])('is refused, before any download, when its provenance names %s', async (_, workflow) => {
    const v = '1.0.0';
    const fetchImpl = eververbRegistry({
      version: v,
      tarball: tarball(v),
      publishedAt: PUBLISHED,
      workflow,
    });
    await expect(
      stageEververb(join(home, '.eververb', 'runtime'), await tenjinRoot(), v, { fetchImpl }),
    ).rejects.toThrow(/other than EverVerb's release workflow/);
    expect(fetchImpl.urls.some((u) => u.endsWith('.tgz'))).toBe(false);
  });

  it('is refused when npm holds no attestations for it, in words that name EverVerb', async () => {
    const v = '1.0.0';
    const fetchImpl = eververbRegistry({
      version: v,
      tarball: tarball(v),
      publishedAt: PUBLISHED,
      noAttestations: true,
    });
    const err = await stageEververb(join(home, '.eververb', 'runtime'), await tenjinRoot(), v, {
      fetchImpl,
    }).then(
      () => {
        throw new Error('staged');
      },
      (e: unknown) => e as CliError,
    );
    expect(err.message).toMatch(/^eververb 1\.0\.0 has no valid build provenance from EverVerb's/);
    expect(err.message).toMatch(/no attestations/);
    expect(err.fix).toMatch(/EverVerb installs only releases/);
    expect(`${err.message} ${err.fix}`).not.toMatch(/tenjin-cli|Tenjin/);
  });

  it('is refused when the tarball is another package', async () => {
    const v = '1.0.0';
    const fetchImpl = eververbRegistry({
      version: v,
      tarball: tarball(v, { name: 'tenjin-cli' }),
      publishedAt: PUBLISHED,
    });
    await expect(
      stageEververb(join(home, '.eververb', 'runtime'), await tenjinRoot(), v, { fetchImpl }),
    ).rejects.toThrow(/eververb/);
  });

  it("reads EverVerb's own pin field, not Tenjin's", async () => {
    const v = '1.0.0';
    const fetchImpl = eververbRegistry({
      version: v,
      tarball: tarball(v, { pinField: 'tenjinRuntime' }),
      publishedAt: PUBLISHED,
    });
    await expect(
      stageEververb(join(home, '.eververb', 'runtime'), await tenjinRoot(), v, { fetchImpl }),
    ).rejects.toThrow(/carries no Node pin/);
  });
});

describe("EverVerb's install, per scope", () => {
  const launch = { node: '/ever/node', entry: '/ever/index.js', version: '1.0.0' };
  const recorder = (fail?: (args: string[]) => boolean) => {
    const calls: { args: string[]; cwd: string; env?: Record<string, string> }[] = [];
    const spawn: UpdateSpawn = async (_cmd, args, opts, onOutput) => {
      calls.push({ args: args.slice(1), cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}) });
      if (fail?.(args.slice(1)) === true) {
        onOutput('Error: plugin install failed\n');
        return { kind: 'exit', code: 1 };
      }
      return { kind: 'exit', code: 0 };
    };
    return { calls, spawn };
  };

  it('runs for the user, each project at its own folder, and Codex, with no questions', async () => {
    const { calls, spawn } = recorder();
    await installEververb(
      launch,
      { claudeUser: true, projects: ['/p/one'], codex: true },
      home,
      true,
      { spawn },
    );
    expect(calls).toEqual([
      {
        args: ['install', '--yes', '--harness', 'claude'],
        cwd: home,
        env: { EVERVERB_NO_UPDATE_CHECK: '1' },
      },
      {
        args: ['install', '--yes', '--harness', 'claude', '--project'],
        cwd: '/p/one',
        env: { EVERVERB_NO_UPDATE_CHECK: '1' },
      },
      {
        args: ['install', '--yes', '--harness', 'codex'],
        cwd: home,
        env: { EVERVERB_NO_UPDATE_CHECK: '1' },
      },
    ]);
  });

  it('creates no wallet where Tenjin had none', async () => {
    const { calls, spawn } = recorder();
    await installEververb(launch, { claudeUser: true, projects: [], codex: false }, home, false, {
      spawn,
    });
    expect(calls[0]?.args).toContain('--no-wallet');
  });

  it("fails with the tail of EverVerb's own output", async () => {
    const { spawn } = recorder((args) => args.includes('codex'));
    await expect(
      installEververb(launch, { claudeUser: true, projects: [], codex: true }, home, true, {
        spawn,
      }),
    ).rejects.toThrow(/install --yes --harness. exited 1: Error: plugin install failed/);
  });

  it('undo tries every uninstall and returns what failed', async () => {
    const { calls, spawn } = recorder((args) => args.includes('claude'));
    const problems = await uninstallEververb(
      launch,
      { claudeUser: true, projects: [], codex: true },
      home,
      { spawn },
    );
    expect(calls.map((c) => c.args)).toEqual([
      ['uninstall', '--all', '--harness', 'claude'],
      ['uninstall', '--harness', 'codex'],
    ]);
    expect(problems).toHaveLength(1);
  });
});

describe.skipIf(!POSIX)('whether the person has set EverVerb up, after an npm move', () => {
  const scopes = { claudeUser: true, projects: [], codex: false };
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    env = { PATH: join(home, 'bin'), CLAUDE_CONFIG_DIR: join(home, 'claude') };
    await mkdir(join(home, 'bin'));
    await mkdir(join(home, 'claude', 'plugins'), { recursive: true });
  });
  const onPath = async () => {
    await writeFile(join(home, 'bin', 'eververb'), '#!/bin/sh\n');
    await chmod(join(home, 'bin', 'eververb'), 0o755);
  };
  const plugins = (ids: string[]) =>
    writeFile(
      join(home, 'claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: Object.fromEntries(ids.map((id) => [id, [{ scope: 'user' }]])),
      }),
    );
  const doctor = (code: number) => {
    const runs: string[][] = [];
    const spawn: UpdateSpawn = async (cmd, args, _opts, onOutput) => {
      runs.push([cmd, ...args]);
      if (code !== 0) onOutput('Hooks: not installed\n');
      return { kind: 'exit', code };
    };
    return { runs, spawn };
  };

  it('is not, while `eververb` is not on PATH', async () => {
    await plugins(['tenjin@tenjin', 'eververb@eververb-cli']);
    const { runs, spawn } = doctor(0);
    expect(await eververbReady(scopes, home, env, { spawn })).toMatch(/not on PATH/);
    expect(runs).toEqual([]);
  });

  it("is not, while Claude Code records Tenjin's plugin and not EverVerb's", async () => {
    await onPath();
    await plugins(['tenjin@tenjin']);
    const { runs, spawn } = doctor(0);
    expect(await eververbReady(scopes, home, env, { spawn })).toMatch(/does not record EverVerb/);
    expect(runs).toEqual([]);
  });

  it("is not, while EverVerb's doctor fails", async () => {
    await onPath();
    await plugins(['tenjin@tenjin', 'eververb@eververb-cli']);
    const { spawn } = doctor(1);
    expect(await eververbReady(scopes, home, env, { spawn })).toMatch(
      /doctor does not pass yet: .*Hooks: not installed/,
    );
  });

  it('is, once its doctor passes: run from PATH, for every scope Tenjin had', async () => {
    await onPath();
    await plugins(['tenjin@tenjin', 'eververb@eververb-cli']);
    const { runs, spawn } = doctor(0);
    expect(await eververbReady(scopes, home, env, { spawn })).toBeNull();
    expect(runs).toEqual([
      [join(home, 'bin', 'eververb'), 'doctor', '--json', '--harness', 'claude'],
    ]);
  });
});

describe("undo of EverVerb's launcher", () => {
  it('removes only a launcher that starts EverVerb’s runtime', async () => {
    const bin = join(home, '.local', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'eververb'), `exec "${join(home, '.eververb', 'runtime')}/x"`);
    await writeFile(join(bin, 'eververb.cmd'), 'someone else’s eververb');
    await removeEververbLaunchers(home);
    expect(existsSync(join(bin, 'eververb'))).toBe(false);
    expect(existsSync(join(bin, 'eververb.cmd'))).toBe(true);
  });
});
