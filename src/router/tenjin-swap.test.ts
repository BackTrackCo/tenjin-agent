import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pkg from '../../package.json';
import type { CommandResult } from '../context';
import { testCtx } from '../context-test-utils';
import { CliError } from '../lib/errors';
import { runtimeDir } from '../lib/paths';
import { installSandbox } from './install-test-utils';
import { renderHostFiles } from './plugin-files';
import { REPLACED_LINE, replaceTenjin } from './tenjin-swap';

/**
 * `eververb install` WHERE TENJIN IS SET UP, through a `claude` that keeps
 * Claude Code's own record of installed plugins: EverVerb set up for Tenjin's
 * scopes, Tenjin's tool names renamed, then Tenjin's plugin, launcher and
 * runtime removed, with the shared data untouched.
 */

let root: string;
let home: string;
let data: string;
let cfg: string;
let work: string;
let hosts: string;
let calls: string;

/**
 * A `claude` that records each command line and keeps `installed_plugins.json`
 * as Claude Code does: `plugin install` adds the scope's entry (a local one
 * names the folder it ran in), `plugin uninstall` removes it. `FAKE_FAIL`
 * names a command (`install`, `uninstall`) that fails instead.
 */
const FAKE = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const line = args.join(' ');
fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json');
const verb = args[0] === 'plugin' ? args[1] : args[0];
if (process.env.FAKE_FAIL === verb) {
  console.log(JSON.stringify({ outcome: 'error', message: verb + ' failed' }));
  process.exit(1);
}
if (line === '--version') console.log('2.1.296 (Claude Code)');
else if (line.startsWith('plugin marketplace list')) console.log('[]');
else if (verb === 'install' || verb === 'uninstall') {
  const scope = args[args.indexOf('--scope') + 1];
  const here = (e) => e.scope === scope && (scope !== 'local' || e.projectPath === process.cwd());
  let record = { version: 2, plugins: {} };
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const kept = (record.plugins[args[2]] || []).filter((e) => !here(e));
  record.plugins[args[2]] =
    verb === 'install' ? [...kept, scope === 'local' ? { scope, projectPath: process.cwd() } : { scope }] : kept;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record));
  console.log(JSON.stringify({ outcome: 'ok' }));
} else console.log(JSON.stringify({ outcome: 'ok' }));
`;

const DENY = { permissions: { deny: ['mcp__plugin_tenjin_router__request', 'WebFetch'] } };
const AGENT =
  '---\nname: researcher\ntools: Read, mcp__plugin_tenjin_router__request\n---\nLook things up.\n';
const WALLET =
  '{"schemaVersion":2,"provider":"local","address":"0x3c0D84055994c3062819Ce8730869D0aDeA4c3Bf"}\n';

beforeEach(async () => {
  ({ root, home, data, cfg, work } = await installSandbox('tenjin-swap-', { dataInHome: true }));
  hosts = join(root, 'pkg', 'dist', 'hosts', 'claude');
  for (const [path, body] of Object.entries(renderHostFiles(pkg.version))) {
    await mkdir(dirname(join(hosts, path)), { recursive: true });
    await writeFile(join(hosts, path), body);
  }
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  calls = join(root, 'calls.log');
  await writeFile(join(bin, 'claude'), FAKE(calls));
  await chmod(join(bin, 'claude'), 0o755);

  // Tenjin, set up at user scope and in one project, with the shared data beside it.
  await writeJson(join(cfg, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'tenjin@tenjin': [{ scope: 'user' }, { scope: 'local', projectPath: work }] },
  });
  await writeJson(join(cfg, 'settings.json'), DENY);
  await mkdir(join(cfg, 'agents'), { recursive: true });
  await writeFile(join(cfg, 'agents', 'researcher.md'), AGENT);
  await writeFile(join(data, 'wallet.json'), WALLET, { mode: 0o600 });
  await writeJson(join(data, 'runtime', 'state.json'), { current: 'tenjin' });
  await writeJson(join(runtimeDir(data), 'state.json'), { current: 'eververb' });
  await mkdir(join(home, '.local', 'bin'), { recursive: true });
  await writeFile(join(home, '.local', 'bin', 'tenjin'), '#!/bin/sh\n# tenjin-runtime-launcher\n');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const exists = async (path: string) => (await stat(path).catch(() => null)) !== null;
const record = async () =>
  JSON.parse(await readFile(join(cfg, 'plugins', 'installed_plugins.json'), 'utf8')) as {
    plugins: Record<string, unknown[]>;
  };
const callLines = async () =>
  (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter((l) => l.length > 0);

function swap(
  extraEnv: Record<string, string> = {},
  installed: CommandResult = { data: {}, humanLines: ['EverVerb is installed.'] },
) {
  return replaceTenjin(installed, testCtx(data), ['claude'], {
    homeDir: home,
    cwd: home,
    env: { PATH: join(root, 'bin'), CLAUDE_CONFIG_DIR: cfg, ...extraEnv },
    hostsDir: hosts,
    cliEntry: join(root, 'pkg', 'dist', 'index.js'),
    runtime: async () => ({
      state: 'skipped',
      root: runtimeDir(data),
      firstTime: false,
      launcher: null,
    }),
  });
}

describe('eververb install where Tenjin is set up', () => {
  it("sets EverVerb up for Tenjin's scopes, renames its tools, then removes Tenjin and keeps the data", async () => {
    const out = await swap();

    expect((await record()).plugins).toEqual({
      'tenjin@tenjin': [],
      'eververb@eververb-cli': [{ scope: 'user' }, { scope: 'local', projectPath: work }],
    });
    const lines = await callLines();
    const installs = lines.flatMap((l, i) => (l.startsWith('plugin install eververb') ? [i] : []));
    const lastInstall = Math.max(-1, ...installs);
    const firstRemoval = lines.findIndex((l) => l.startsWith('plugin uninstall tenjin@tenjin'));
    expect(lastInstall).toBeGreaterThan(-1);
    expect(firstRemoval).toBeGreaterThan(lastInstall);
    expect(lines).toContain('plugin marketplace remove tenjin --json');

    expect(JSON.parse(await readFile(join(cfg, 'settings.json'), 'utf8'))).toEqual({
      permissions: { deny: ['mcp__plugin_eververb_router__request', 'WebFetch'] },
    });
    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(
      AGENT.replace('mcp__plugin_tenjin_router', 'mcp__plugin_eververb_router'),
    );

    expect(await readFile(join(data, 'wallet.json'), 'utf8')).toBe(WALLET);
    expect(await exists(join(home, '.local', 'bin', 'tenjin'))).toBe(false);
    expect(await exists(join(data, 'runtime'))).toBe(false);
    expect(await exists(join(runtimeDir(data), 'state.json'))).toBe(true);
    expect(out.humanLines).toEqual(['EverVerb is installed.', REPLACED_LINE]);
  });

  it("leaves Tenjin's setup in place when EverVerb cannot be set up first", async () => {
    // Claude Code refuses the plugin, and the folder it would fall back to is somebody else's file.
    await mkdir(join(cfg, 'skills'), { recursive: true });
    await writeFile(join(cfg, 'skills', 'eververb-router'), 'not ours');
    const err = await swap({ FAKE_FAIL: 'install' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/^Tenjin was not replaced: /);
    expect((await record()).plugins['tenjin@tenjin']).toHaveLength(2);
    expect((await callLines()).some((l) => l.startsWith('plugin uninstall'))).toBe(false);
    expect(JSON.parse(await readFile(join(cfg, 'settings.json'), 'utf8'))).toEqual(DENY);
    expect(await exists(join(home, '.local', 'bin', 'tenjin'))).toBe(true);
    expect(await exists(join(data, 'runtime', 'state.json'))).toBe(true);
  });

  it("puts the renamed rules back when Tenjin's plugin cannot be removed", async () => {
    const err = await swap({ FAKE_FAIL: 'uninstall' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    expect((await record()).plugins['tenjin@tenjin']).toHaveLength(2);
    expect(JSON.parse(await readFile(join(cfg, 'settings.json'), 'utf8'))).toEqual(DENY);
    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(AGENT);
    expect(await exists(join(home, '.local', 'bin', 'tenjin'))).toBe(true);
    expect(await exists(join(data, 'runtime', 'state.json'))).toBe(true);
  });

  it('changes nothing where Tenjin was never set up', async () => {
    await rm(join(cfg, 'plugins'), { recursive: true });
    await rm(join(data, 'runtime'), { recursive: true });
    await rm(join(home, '.local', 'bin', 'tenjin'));
    const installed = { data: {}, humanLines: ['EverVerb is installed.'] };

    expect(await swap({}, installed)).toBe(installed);
    expect(await callLines()).toEqual([]);
    expect(JSON.parse(await readFile(join(cfg, 'settings.json'), 'utf8'))).toEqual(DENY);
  });
});
