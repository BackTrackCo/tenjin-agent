import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pkg from '../../package.json';
import type { CommandResult } from '../context';
import { testCtx } from '../context-test-utils';
import { CliError } from '../lib/errors';
import { runtimeDir } from '../lib/paths';
import { installSandbox } from './install-test-utils';
import { renderHostFiles } from './plugin-files';
import { accessOf } from './agent-tools';
import { checkTenjin, REPLACED_LINE, replaceTenjin, type TenjinSwapDeps } from './tenjin-swap';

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
/** A project Claude Code knows where Tenjin was never set up itself. */
let other: string;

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

/** A `codex` that records each command line and reports itself as Codex `version`. */
const CODEX = (log: string, version: string) => `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv[2] === '--version') console.log('codex-cli ${version}');
`;

const TENJIN = 'mcp__plugin_tenjin_router__request';
const EVERVERB = 'mcp__plugin_eververb_router__request';
const DENY = { permissions: { deny: [TENJIN, 'WebFetch'] } };
const ALLOW = { permissions: { allow: [TENJIN] } };
const AGENT = `---\nname: researcher\ntools: Read, ${TENJIN}\n---\nLook things up.\n`;
/** An agent denied the router's tool in a `- item` list, with no allowlist. */
const GUARDED = `---\nname: guarded\ndisallowedTools:\n  - ${TENJIN}\n---\nNo paid lookups.\n`;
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
  // An agent kept in a dotfiles folder and linked in.
  await mkdir(join(root, 'dotfiles'), { recursive: true });
  await writeFile(join(root, 'dotfiles', 'linked.md'), AGENT);
  await symlink(join(root, 'dotfiles', 'linked.md'), join(cfg, 'agents', 'linked.md'));
  // A project where the person allowed Tenjin's tool once, known only to Claude Code.
  other = join(root, 'other');
  await writeJson(join(other, '.claude', 'settings.local.json'), ALLOW);
  await writeJson(join(cfg, '.claude.json'), { projects: { [other]: {} } });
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
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown;
const record = async () =>
  (await json(join(cfg, 'plugins', 'installed_plugins.json'))) as {
    plugins: Record<string, unknown[]>;
  };
const callLines = async () =>
  (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter((l) => l.length > 0);

/** `eververb install`'s two calls around its own install, as `src/cli/core.ts` makes them. */
async function swap(
  extraEnv: Record<string, string> = {},
  installed: CommandResult = { data: {}, humanLines: ['EverVerb is installed.'] },
  more: Partial<TenjinSwapDeps> = {},
) {
  const deps = {
    homeDir: home,
    cwd: home,
    env: {
      PATH: join(root, 'bin'),
      CLAUDE_CONFIG_DIR: cfg,
      CODEX_HOME: join(root, 'codex'),
      ...extraEnv,
    },
    hostsDir: hosts,
    cliEntry: join(root, 'pkg', 'dist', 'index.js'),
    runtime: async () => ({
      state: 'skipped' as const,
      root: runtimeDir(data),
      firstTime: false,
      launcher: null,
    }),
    ...more,
  };
  const setup = await checkTenjin(testCtx(data), deps);
  return setup === null
    ? installed
    : replaceTenjin(installed, testCtx(data), setup, ['claude'], deps);
}

/** Tenjin set up for Codex too, with a `codex` of `version` on PATH; returns its command log. */
async function withCodex(version: string): Promise<string> {
  const log = join(root, 'codex.log');
  await writeFile(join(root, 'bin', 'codex'), CODEX(log, version));
  await chmod(join(root, 'bin', 'codex'), 0o755);
  await writeJson(join(data, 'installed-hosts.json'), { hosts: ['claude', 'codex'] });
  await mkdir(join(root, 'codex'), { recursive: true });
  return log;
}

/** Tenjin's setup, all still in place. */
async function expectTenjinKept(): Promise<void> {
  expect((await record()).plugins['tenjin@tenjin']).toHaveLength(2);
  expect(await exists(join(home, '.local', 'bin', 'tenjin'))).toBe(true);
  expect(await exists(join(data, 'runtime', 'state.json'))).toBe(true);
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

    expect(await json(join(cfg, 'settings.json'))).toEqual({
      permissions: { deny: [EVERVERB, 'WebFetch'] },
    });
    expect(await json(join(other, '.claude', 'settings.local.json'))).toEqual({
      permissions: { allow: [EVERVERB] },
    });
    const renamedAgent = AGENT.replace(TENJIN, EVERVERB);
    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(renamedAgent);
    expect(await readFile(join(root, 'dotfiles', 'linked.md'), 'utf8')).toBe(renamedAgent);

    expect(await readFile(join(data, 'wallet.json'), 'utf8')).toBe(WALLET);
    expect(await exists(join(home, '.local', 'bin', 'tenjin'))).toBe(false);
    expect(await exists(join(data, 'runtime'))).toBe(false);
    expect(await exists(join(runtimeDir(data), 'state.json'))).toBe(true);
    expect(out.humanLines).toEqual(['EverVerb is installed.', REPLACED_LINE]);
  });

  it("leaves Tenjin's setup in place when EverVerb cannot be set up first, its rules naming both", async () => {
    // Claude Code refuses the plugin, and the folder it would fall back to is somebody else's file.
    await mkdir(join(cfg, 'skills'), { recursive: true });
    await writeFile(join(cfg, 'skills', 'eververb-router'), 'not ours');
    const err = await swap({ FAKE_FAIL: 'install' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/^Tenjin was not fully replaced: /);
    expect((await callLines()).some((l) => l.startsWith('plugin uninstall'))).toBe(false);
    await expectTenjinKept();
    expect(await json(join(cfg, 'settings.json'))).toEqual({
      permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
    });
  });

  it("keeps Tenjin's rules, and adds EverVerb's beside them, when Tenjin's plugin cannot be removed", async () => {
    const err = await swap({ FAKE_FAIL: 'uninstall' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    await expectTenjinKept();
    expect(await json(join(cfg, 'settings.json'))).toEqual({
      permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
    });
    expect(await json(join(other, '.claude', 'settings.local.json'))).toEqual({
      permissions: { allow: [TENJIN, EVERVERB] },
    });
    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(
      AGENT.replace(TENJIN, `${TENJIN}, ${EVERVERB}`),
    );
  });

  it("keeps an agent's denial for both tools when Tenjin's plugin cannot be removed", async () => {
    await writeFile(join(cfg, 'agents', 'guarded.md'), GUARDED);
    await swap({ FAKE_FAIL: 'uninstall' }).catch(() => undefined);

    const guarded = await readFile(join(cfg, 'agents', 'guarded.md'), 'utf8');
    expect(accessOf(guarded, TENJIN)).toBe('excluded');
    expect(accessOf(guarded, EVERVERB)).toBe('excluded');
  });

  it("removes only the files Tenjin's plugin folder ships, and keeps what the person added", async () => {
    const folder = join(cfg, 'skills', 'tenjin-router');
    await writeJson(join(folder, '.claude-plugin', 'plugin.json'), {
      name: 'tenjin',
      metadata: { 'tenjin-cli': '0.0.1' },
    });
    await writeJson(join(folder, '.mcp.json'), {});
    await mkdir(join(folder, 'skills', 'tenjin-pay'), { recursive: true });
    await writeFile(join(folder, 'skills', 'tenjin-pay', 'SKILL.md'), 'Tenjin pay\n');
    const mine = join(folder, 'skills', 'mine', 'SKILL.md');
    await mkdir(dirname(mine), { recursive: true });
    await writeFile(mine, 'My own skill\n');
    await swap();

    expect(await readFile(mine, 'utf8')).toBe('My own skill\n');
    expect(await exists(join(folder, '.claude-plugin', 'plugin.json'))).toBe(false);
    expect(await exists(join(folder, '.mcp.json'))).toBe(false);
    expect(await exists(join(folder, 'skills', 'tenjin-pay'))).toBe(false);
  });

  it("refuses before anything is written when Claude Code's plugin record cannot be read", async () => {
    await writeFile(join(cfg, 'plugins', 'installed_plugins.json'), '{not json');
    const err = await swap().catch((e: unknown) => e);

    expect((err as CliError).message).toMatch(/Nothing was changed\.$/);
    expect(await callLines()).toEqual([]);
    expect(await exists(join(data, 'runtime', 'state.json'))).toBe(true);
    expect(await json(join(cfg, 'settings.json'))).toEqual(DENY);
  });

  it("refuses before anything is written when Codex lists Tenjin's plugin and no codex runs", async () => {
    await writeJson(join(data, 'installed-hosts.json'), { hosts: ['claude', 'codex'] });
    await mkdir(join(root, 'codex'), { recursive: true });
    await writeFile(
      join(root, 'codex', 'config.toml'),
      '[plugins."tenjin@tenjin"]\nenabled = true\n',
    );
    const err = await swap().catch((e: unknown) => e);

    expect((err as CliError).message).toMatch(/no `codex` command was found/);
    expect(await callLines()).toEqual([]);
    await expectTenjinKept();
    expect(await exists(join(data, 'installed-hosts.json'))).toBe(true);
  });

  it.each([
    ['a comment on the line', `disallowedTools: ${TENJIN} # no paid calls`],
    ['a comment among its items', `disallowedTools:\n  # paid\n  - ${TENJIN}`],
    ['a bracketed list over several lines', `disallowedTools: [\n  ${TENJIN}\n]`],
    ['a quoted value', `disallowedTools: "${TENJIN}"`],
  ])("refuses before anything is written when an agent's tool list has %s", async (_, list) => {
    const agent = `---\nname: guarded\n${list}\n---\nNo paid lookups.\n`;
    await writeFile(join(cfg, 'agents', 'guarded.md'), agent);
    const err = await swap().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toContain(await realpath(join(cfg, 'agents', 'guarded.md')));
    expect((err as CliError).message).toMatch(/Nothing was changed\.$/);
    expect(await callLines()).toEqual([]);
    expect(await readFile(join(cfg, 'agents', 'guarded.md'), 'utf8')).toBe(agent);
    await expectTenjinKept();
  });

  it("refuses before anything is written when Codex is too old for EverVerb's plugin", async () => {
    const codex = await withCodex('0.148.0');
    // Never the real Codex install, which would run the `codex` on this machine's PATH.
    const codexInstall = async () => {
      throw new Error('the Codex install ran');
    };
    const err = await swap({}, undefined, { codexInstall }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/Codex 0\.148\.0 is too old.*Nothing was changed\.$/);
    expect((err as CliError).fix).toMatch(
      /^Update Codex to \S+ or later, then run `eververb install`/,
    );
    expect(await callLines()).toEqual([]);
    expect(await readFile(codex, 'utf8')).toBe('--version\n');
    await expectTenjinKept();
  });

  it("removes Tenjin's Codex plugin only once Codex lists EverVerb's", async () => {
    await withCodex('0.150.0');
    const codexCalls: string[] = [];
    const runCodex = async (args: string[]) => {
      codexCalls.push(args.join(' '));
      return { code: 0, stdout: '{}', stderr: '' };
    };
    // A Codex install that returned without adding the plugin.
    const err = await swap({}, undefined, { codexInstall: async () => undefined, runCodex }).catch(
      (e: unknown) => e,
    );

    expect((err as CliError).message).toMatch(
      /^Tenjin was not fully replaced: Codex does not list/,
    );
    expect(codexCalls).toEqual([]);
    await expectTenjinKept();
    expect(await exists(join(data, 'installed-hosts.json'))).toBe(true);

    const register = async () =>
      writeFile(
        join(root, 'codex', 'config.toml'),
        '[plugins."eververb@eververb-cli"]\nenabled = true\n',
      );
    await swap({}, undefined, { codexInstall: register, runCodex });

    expect(codexCalls).toContain('plugin remove tenjin@tenjin --json');
    expect((await record()).plugins['tenjin@tenjin']).toEqual([]);
  });

  it("clears Tenjin's marketplace from the project settings of a project install", async () => {
    // What `claude plugin install --scope local` wrote there for Tenjin, beside someone else's.
    const elsewhere = { source: { source: 'github', repo: 'acme/plugins' } };
    await writeJson(join(work, '.claude', 'settings.local.json'), {
      enabledPlugins: { 'acme@acme': true },
      extraKnownMarketplaces: {
        tenjin: { source: { source: 'directory', path: join(data, 'runtime', 'claude') } },
        acme: elsewhere,
      },
    });
    await swap();

    expect(await json(join(work, '.claude', 'settings.local.json'))).toEqual({
      enabledPlugins: { 'acme@acme': true },
      extraKnownMarketplaces: { acme: elsewhere },
    });
  });

  it("clears Tenjin's marketplace from shared project settings through their link", async () => {
    const shared = join(root, 'dotfiles', 'claude-settings.local.json');
    await writeJson(shared, {
      extraKnownMarketplaces: {
        tenjin: { source: { source: 'directory', path: join(data, 'runtime', 'claude') } },
      },
    });
    await mkdir(join(work, '.claude'), { recursive: true });
    await symlink(shared, join(work, '.claude', 'settings.local.json'));
    await swap();

    expect((await lstat(join(work, '.claude', 'settings.local.json'))).isSymbolicLink()).toBe(true);
    expect(await json(shared)).toEqual({ extraKnownMarketplaces: {} });
  });

  it('leaves each rule once when a retry finishes what a failed run began', async () => {
    await writeFile(join(cfg, 'agents', 'guarded.md'), GUARDED);
    await swap({ FAKE_FAIL: 'uninstall' }).catch(() => undefined);
    await swap();

    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(
      AGENT.replace(TENJIN, EVERVERB),
    );
    expect(await readFile(join(cfg, 'agents', 'guarded.md'), 'utf8')).toBe(
      GUARDED.replace(TENJIN, EVERVERB),
    );
    expect(await json(join(cfg, 'settings.json'))).toEqual({
      permissions: { deny: [EVERVERB, 'WebFetch'] },
    });
    expect(await json(join(other, '.claude', 'settings.local.json'))).toEqual({
      permissions: { allow: [EVERVERB] },
    });
  });

  it("removes Tenjin's update cache and plugin stamp, and keeps EverVerb's and the shared data", async () => {
    const kept = [
      join(data, 'eververb-update-check.json'),
      join(data, 'alive', 'eververb-plugin-loaded.json'),
      join(data, 'alive', 'session-0f1e2d.json'),
      join(data, 'config.json'),
    ];
    const tenjins = [join(data, 'update-check.json'), join(data, 'alive', 'plugin-loaded.json')];
    for (const path of [...kept, ...tenjins]) await writeJson(path, {});
    await swap();

    for (const path of tenjins) expect(await exists(path)).toBe(false);
    for (const path of kept) expect(await exists(path)).toBe(true);
    expect(await readFile(join(data, 'wallet.json'), 'utf8')).toBe(WALLET);
  });

  it('changes nothing where Tenjin was never set up', async () => {
    await rm(join(cfg, 'plugins'), { recursive: true });
    await rm(join(data, 'runtime'), { recursive: true });
    await rm(join(home, '.local', 'bin', 'tenjin'));
    const installed = { data: {}, humanLines: ['EverVerb is installed.'] };

    expect(await swap({}, installed)).toBe(installed);
    expect(await callLines()).toEqual([]);
    expect(await json(join(cfg, 'settings.json'))).toEqual(DENY);
  });
});
