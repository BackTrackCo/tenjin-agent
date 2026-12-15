import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UpdateSpawn } from '../commands/update';
import type { CliError } from '../lib/errors';
import { eververbRegistry } from './bridge-test-utils';
import { installEververb, stageEververb } from './eververb-install';

const POSIX = process.platform !== 'win32';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'eververb-install-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** An `eververb` tarball as its release publishes it. */
function tarball(version: string, name = 'eververb'): Buffer {
  const dir = mkdtempSync(join(home, 'tgz-'));
  mkdirSync(join(dir, 'package', 'dist'), { recursive: true });
  writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(join(dir, 'package', 'dist', 'index.js'), '//');
  return execFileSync('tar', ['-czf', '-', '-C', dir, 'package']);
}

const PUBLISHED = '2026-12-12T09:00:00.000Z';
const root = () => join(home, '.tenjin', 'eververb-move', 'stage');

describe.skipIf(!POSIX)('EverVerb, staged to run its install', () => {
  it('is unpacked only from a release whose provenance names EverVerb’s release workflow', async () => {
    const v = '1.0.0';
    const fetchImpl = eververbRegistry({ version: v, tarball: tarball(v), publishedAt: PUBLISHED });

    const launch = await stageEververb(root(), v, { fetchImpl });

    expect(launch.version).toBe(v);
    expect(readFileSync(launch.entry, 'utf8')).toBe('//');
    expect(launch.node).toBe(process.execPath);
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
    await expect(stageEververb(root(), v, { fetchImpl })).rejects.toThrow(
      /other than EverVerb's release workflow/,
    );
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
    const err = await stageEververb(root(), v, { fetchImpl }).then(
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
      tarball: tarball(v, 'tenjin-cli'),
      publishedAt: PUBLISHED,
    });
    await expect(stageEververb(root(), v, { fetchImpl })).rejects.toThrow(/eververb/);
  });
});

describe('`eververb install`', () => {
  const launch = { node: '/node', entry: '/stage/dist/index.js', version: '1.0.0' };

  it('runs with no arguments but `install`, from home, with the environment as it is', async () => {
    const calls: { cmd: string; args: string[]; cwd: string; env: unknown }[] = [];
    const spawn: UpdateSpawn = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
      return { kind: 'exit', code: 0 };
    };
    await installEververb(launch, home, { spawn });
    expect(calls).toEqual([
      { cmd: '/node', args: ['/stage/dist/index.js', 'install'], cwd: home, env: undefined },
    ]);
  });

  it("fails with the tail of EverVerb's own output when it prints no JSON result", async () => {
    const spawn: UpdateSpawn = async (_c, _a, _o, onOutput) => {
      onOutput('Setting up EverVerb...\nClaude Code could not install the plugin\n');
      return { kind: 'exit', code: 1 };
    };
    await expect(installEververb(launch, home, { spawn })).rejects.toThrow(
      '`eververb install` exited 1: Setting up EverVerb... Claude Code could not install the plugin',
    );
  });
});
