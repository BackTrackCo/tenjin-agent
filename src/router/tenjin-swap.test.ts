import { chmod, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
import {
  checkTenjin,
  coverBoth,
  installThenReplace,
  REPLACED_LINE,
  replaceTenjin,
  type TenjinSwapDeps,
} from './tenjin-swap';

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
 * names the folder it ran in) and turns the plugin on in that scope's settings
 * file, `plugin uninstall` removes the entry. `FAKE_FAIL` names a command
 * (`install`, `uninstall`), or a command at one scope (`install local`), that
 * fails instead. `FAKE_WATCH` names a file copied beside itself (`.at-uninstall`)
 * when `plugin uninstall` runs.
 */
const FAKE = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const line = args.join(' ');
fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json');
const verb = args[0] === 'plugin' ? args[1] : args[0];
const scope = args.includes('--scope') ? args[args.indexOf('--scope') + 1] : undefined;
if ([verb, verb + ' ' + scope].includes(process.env.FAKE_FAIL)) {
  console.log(JSON.stringify({ outcome: 'error', message: verb + ' failed' }));
  process.exit(1);
}
if (line === '--version') console.log('2.1.296 (Claude Code)');
else if (line.startsWith('plugin marketplace list')) console.log('[]');
else if (verb === 'install' || verb === 'uninstall') {
  const here = (e) => e.scope === scope && (scope !== 'local' || e.projectPath === process.cwd());
  let record = { version: 2, plugins: {} };
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const kept = (record.plugins[args[2]] || []).filter((e) => !here(e));
  record.plugins[args[2]] =
    verb === 'install' ? [...kept, scope === 'local' ? { scope, projectPath: process.cwd() } : { scope }] : kept;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record));
  if (verb === 'uninstall' && process.env.FAKE_WATCH) {
    fs.copyFileSync(process.env.FAKE_WATCH, process.env.FAKE_WATCH + '.at-uninstall');
  }
  if (verb === 'install') {
    const settings =
      scope === 'user'
        ? path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json')
        : path.join(process.cwd(), '.claude', scope === 'local' ? 'settings.local.json' : 'settings.json');
    let json = {};
    try { json = JSON.parse(fs.readFileSync(settings, 'utf8')); } catch {}
    json.enabledPlugins = { ...json.enabledPlugins, [args[2]]: true };
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify(json, null, 2));
  }
  console.log(JSON.stringify({ outcome: 'ok' }));
} else console.log(JSON.stringify({ outcome: 'ok' }));
`;

const TENJIN = 'mcp__plugin_tenjin_router__request';
const EVERVERB = 'mcp__plugin_eververb_router__request';
const DENY = { permissions: { deny: [TENJIN, 'WebFetch'] } };
const ALLOW = { permissions: { allow: [TENJIN] } };
const AGENT = `---\nname: researcher\ntools: Read, ${TENJIN}\n---\nLook things up.\n`;
/** An agent denied the router's tool in a `- item` list, with no allowlist. */
const GUARDED = `---\nname: guarded\ndisallowedTools:\n  - ${TENJIN}\n---\nNo paid lookups.\n`;
/** A hook in agent frontmatter that blocks the tools `matcher` names. */
const HOOK = (matcher: string) =>
  `hooks:\n  PreToolUse:\n    - matcher: ${matcher}\n      hooks:\n        - type: command\n          command: exit 2`;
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

/** `eververb install`'s calls around its own install (`install`), through the functions `src/cli/core.ts` calls. */
async function swap(
  extraEnv: Record<string, string> = {},
  install: () => Promise<CommandResult> = async () => ({
    data: {},
    humanLines: ['EverVerb is installed.'],
  }),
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
  if (setup !== null) await coverBoth(setup);
  return installThenReplace(setup, install, (installed, found) =>
    replaceTenjin(installed, testCtx(data), found, ['claude'], deps),
  );
}

/** Tenjin set up for Codex too, with a `codex` on PATH (never run: the tests inject its commands). */
async function withCodex(): Promise<void> {
  await writeFile(join(root, 'bin', 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await writeJson(join(data, 'installed-hosts.json'), { hosts: ['claude', 'codex'] });
  await mkdir(join(root, 'codex'), { recursive: true });
}

/** Tenjin's setup, all still in place. */
async function expectTenjinKept(): Promise<void> {
  expect((await record()).plugins['tenjin@tenjin']).toHaveLength(2);
  expect(await exists(join(home, '.local', 'bin', 'tenjin'))).toBe(true);
  expect(await exists(join(data, 'runtime', 'state.json'))).toBe(true);
}

describe('eververb install where Tenjin is set up', () => {
  it("sets EverVerb up for Tenjin's scopes, names its tools beside Tenjin's, then removes Tenjin and keeps the data", async () => {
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

    expect(await json(join(cfg, 'settings.json'))).toMatchObject({
      permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
    });
    expect(await json(join(other, '.claude', 'settings.local.json'))).toEqual({
      permissions: { allow: [TENJIN, EVERVERB] },
    });
    const bothAgent = AGENT.replace(TENJIN, `${TENJIN}, ${EVERVERB}`);
    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(bothAgent);
    expect(await readFile(join(root, 'dotfiles', 'linked.md'), 'utf8')).toBe(bothAgent);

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
    expect(await json(join(cfg, 'settings.json'))).toMatchObject({
      permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
    });
  });

  it("keeps Tenjin's rules, and adds EverVerb's beside them, when Tenjin's plugin cannot be removed", async () => {
    const err = await swap({ FAKE_FAIL: 'uninstall' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    await expectTenjinKept();
    expect(await json(join(cfg, 'settings.json'))).toMatchObject({
      permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
    });
    expect(await json(join(other, '.claude', 'settings.local.json'))).toEqual({
      permissions: { allow: [TENJIN, EVERVERB] },
    });
    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(
      AGENT.replace(TENJIN, `${TENJIN}, ${EVERVERB}`),
    );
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
    ['one line', `disallowedTools: Read, ${TENJIN}`, true],
    ['brackets', `disallowedTools: [Read, ${TENJIN}]`, true],
    ['a comment on the line', `disallowedTools: ${TENJIN} # no paid calls`, true],
    ['- items', `disallowedTools:\n  - ${TENJIN}`, true],
    ['a comment among its items', `disallowedTools:\n  # paid\n  - ${TENJIN}`, true],
    ['a quoted entry in brackets', `disallowedTools: [Read, "${TENJIN}"]`, true],
    ['the bare server', 'disallowedTools: mcp__plugin_tenjin_router', true],
    ['a star', 'disallowedTools: mcp__plugin_tenjin_router__*', true],
    [
      "- items, with EverVerb's tool allowed in another list",
      `tools:\n  - Read\n  - ${EVERVERB}\ndisallowedTools:\n  - ${TENJIN}`,
      true,
    ],
    ['brackets over several lines', `disallowedTools: [\n  ${TENJIN}\n]`, false],
    ['a quoted value', `disallowedTools: "${TENJIN}"`, false],
    ['a hook matcher', HOOK(TENJIN), false],
    ['a quoted hook matcher', HOOK(`"${TENJIN}"`), false],
    ['a description', `description: "${TENJIN}"`, false],
  ])(
    "an agent's denial written as %s denies both tools, or refuses before any write",
    async (_, list, edits) => {
      const path = join(cfg, 'agents', 'guarded.md');
      const agent = `---\nname: guarded\n${list}\n---\nNo paid lookups.\n`;
      await writeFile(path, agent);
      const err = await swap().catch((e: unknown) => e);

      if (edits) {
        expect(err).not.toBeInstanceOf(Error);
        expect(accessOf(await readFile(path, 'utf8'), TENJIN)).toBe('excluded');
        expect(accessOf(await readFile(path, 'utf8'), EVERVERB)).toBe('excluded');
        return;
      }
      expect((err as CliError).message).toContain(await realpath(path));
      expect((err as CliError).message).toMatch(/Nothing was changed\.$/);
      expect(await callLines()).toEqual([]);
      expect(await readFile(path, 'utf8')).toBe(agent);
      await expectTenjinKept();
    },
  );

  it('leaves a file with no frontmatter in an agents folder as it is', async () => {
    const notes = `Agents here never call ${TENJIN}.\n`;
    await writeFile(join(cfg, 'agents', 'README.md'), notes);
    await swap();

    expect(await readFile(join(cfg, 'agents', 'README.md'), 'utf8')).toBe(notes);
    expect((await record()).plugins['tenjin@tenjin']).toEqual([]);
  });

  it("names EverVerb's tool in a project settings file linked to a file not named .json", async () => {
    const target = join(root, 'dotfiles', 'claude-settings');
    await writeFile(target, `${JSON.stringify(DENY, null, 2)}\n`);
    await mkdir(join(work, '.claude'), { recursive: true });
    await symlink(target, join(work, '.claude', 'settings.json'));
    await swap();

    expect(await json(target)).toEqual({ permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] } });
  });

  it("removes nothing while the Codex step fails, and Tenjin's Codex plugin once Codex lists EverVerb's", async () => {
    await withCodex();
    const codexCalls: string[] = [];
    const runCodex = async (args: string[]) => {
      codexCalls.push(args.join(' '));
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const failing = [
      async () => {
        throw new Error('codex plugin add failed');
      },
      // An install that returned without adding the plugin.
      async () => undefined,
    ];
    for (const codexInstall of failing) {
      const err = await swap({}, undefined, { codexInstall, runCodex }).catch((e: unknown) => e);

      expect((err as CliError).message).toMatch(/^Tenjin was not fully replaced: /);
      // Claude Code keeps Tenjin's plugin beside EverVerb's, and each rule names both.
      expect(codexCalls).toEqual([]);
      expect((await callLines()).some((l) => l.startsWith('plugin uninstall'))).toBe(false);
      await expectTenjinKept();
      expect((await record()).plugins['eververb@eververb-cli']).toHaveLength(2);
      expect(await json(join(cfg, 'settings.json'))).toMatchObject({
        permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
      });
      expect(await exists(join(data, 'installed-hosts.json'))).toBe(true);
    }

    const register = async () =>
      writeFile(
        join(root, 'codex', 'config.toml'),
        '[plugins."eververb@eververb-cli"]\nenabled = true\n',
      );
    await swap({}, undefined, { codexInstall: register, runCodex });

    expect(codexCalls).toContain('plugin remove tenjin@tenjin --json');
    expect((await record()).plugins['tenjin@tenjin']).toEqual([]);
  });

  it.each([
    ['at local scope in the project it is set up for', 'local', 'user'],
    ['at user scope, while a project keeps it on', 'user', 'local'],
  ] as const)('keeps EverVerb off where Tenjin was turned off %s', async (_, offAt, onAt) => {
    const at = {
      user: join(cfg, 'settings.json'),
      local: join(work, '.claude', 'settings.local.json'),
    };
    await writeJson(at[offAt], { enabledPlugins: { 'tenjin@tenjin': false } });
    await swap();

    expect(await json(at[offAt])).toEqual({
      enabledPlugins: { 'tenjin@tenjin': false, 'eververb@eververb-cli': false },
    });
    expect(await json(at[onAt])).toMatchObject({
      enabledPlugins: { 'eververb@eververb-cli': true },
    });
  });

  it('keeps EverVerb off where Tenjin was turned off when a later install fails', async () => {
    await writeJson(join(cfg, 'settings.json'), { enabledPlugins: { 'tenjin@tenjin': false } });
    // The project install fails, and the folder it would fall back to is somebody else's file.
    await mkdir(join(work, '.claude', 'skills'), { recursive: true });
    await writeFile(join(work, '.claude', 'skills', 'eververb-router'), 'not ours');
    const err = await swap({ FAKE_FAIL: 'install local' }).catch((e: unknown) => e);

    expect((err as CliError).message).toMatch(/^Tenjin was not fully replaced: /);
    expect(await json(join(cfg, 'settings.json'))).toEqual({
      enabledPlugins: { 'tenjin@tenjin': false, 'eververb@eververb-cli': false },
    });
  });

  it("turns EverVerb off where Tenjin was turned off before Tenjin's plugin is removed", async () => {
    const settings = join(cfg, 'settings.json');
    await writeJson(settings, { enabledPlugins: { 'tenjin@tenjin': false } });
    await swap({ FAKE_WATCH: settings });

    expect(await json(`${settings}.at-uninstall`)).toMatchObject({
      enabledPlugins: { 'eververb@eververb-cli': false },
    });
  });

  it('keeps EverVerb off where Tenjin was turned off when the install step fails after Claude Code', async () => {
    const off = { 'tenjin@tenjin': false };
    await writeJson(join(cfg, 'settings.json'), { enabledPlugins: off });
    // Claude Code's install turns EverVerb on at user scope, then the Codex install fails.
    const install = async (): Promise<CommandResult> => {
      await writeJson(join(cfg, 'settings.json'), {
        enabledPlugins: { ...off, 'eververb@eververb-cli': true },
      });
      throw new Error('codex plugin add failed');
    };
    const err = await swap({}, install).catch((e: unknown) => e);

    expect((err as Error).message).toBe('codex plugin add failed');
    await expectTenjinKept();
    expect(await json(join(cfg, 'settings.json'))).toEqual({
      enabledPlugins: { ...off, 'eververb@eververb-cli': false },
    });
  });

  it("ends with the install step's error when EverVerb cannot be turned off after it", async () => {
    const dir = join(work, '.claude');
    await writeJson(join(dir, 'settings.local.json'), {
      enabledPlugins: { 'tenjin@tenjin': false },
    });
    // Claude Code's install turns EverVerb on, then the folder turns read-only and the Codex install fails.
    const install = async (): Promise<CommandResult> => {
      await writeJson(join(dir, 'settings.local.json'), {
        enabledPlugins: { 'tenjin@tenjin': false, 'eververb@eververb-cli': true },
      });
      await chmod(dir, 0o555);
      throw new Error('codex plugin add failed');
    };
    const err = await swap({}, install).catch((e: unknown) => e);
    await chmod(dir, 0o755);

    expect((err as Error).message).toBe('codex plugin add failed');
  });

  it('names each tool once when a retry finishes what a failed run began', async () => {
    await writeFile(join(cfg, 'agents', 'guarded.md'), GUARDED);
    await swap({ FAKE_FAIL: 'uninstall' }).catch(() => undefined);
    await swap();

    expect(await readFile(join(cfg, 'agents', 'researcher.md'), 'utf8')).toBe(
      AGENT.replace(TENJIN, `${TENJIN}, ${EVERVERB}`),
    );
    expect(await readFile(join(cfg, 'agents', 'guarded.md'), 'utf8')).toBe(
      GUARDED.replace(`  - ${TENJIN}`, `  - ${TENJIN}\n  - ${EVERVERB}`),
    );
    expect(await json(join(cfg, 'settings.json'))).toMatchObject({
      permissions: { deny: [TENJIN, EVERVERB, 'WebFetch'] },
    });
  });

  it("stops before EverVerb is set up when a file cannot take EverVerb's name", async () => {
    const setup = (await checkTenjin(testCtx(data), {
      homeDir: home,
      cwd: home,
      env: { PATH: join(root, 'bin'), CLAUDE_CONFIG_DIR: cfg, CODEX_HOME: join(root, 'codex') },
    }))!;
    // The folder turns read-only after the check, so the write itself fails.
    await chmod(cfg, 0o555);
    const err = await coverBoth(setup).catch((e: unknown) => e);
    await chmod(cfg, 0o755);

    expect((err as CliError).message).toMatch(/^Tenjin was not replaced: .*settings\.json/);
    expect((err as CliError).message).toMatch(/EverVerb was not set up\.$/);
    expect(await json(join(cfg, 'settings.json'))).toEqual(DENY);
  });

  it('changes nothing where Tenjin was never set up', async () => {
    await rm(join(cfg, 'plugins'), { recursive: true });
    await rm(join(data, 'runtime'), { recursive: true });
    await rm(join(home, '.local', 'bin', 'tenjin'));
    const installed = { data: {}, humanLines: ['EverVerb is installed.'] };

    expect(await swap({}, async () => installed)).toBe(installed);
    expect(await callLines()).toEqual([]);
    expect(await json(join(cfg, 'settings.json'))).toEqual(DENY);
  });
});
