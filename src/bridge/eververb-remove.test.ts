import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testCtx } from '../context-test-utils';
import { LAUNCHER_MARKER } from '../router/plugin-files';
import { e2eFakes } from './eververb-e2e-fakes';
import {
  removeTenjin,
  renameInAgent,
  renameInSettings,
  renameToolNames,
  restoreToolNames,
  MAX_ENTRIES,
  type RewrittenFile,
  TooManyAgentFiles,
  UnsafeRewrite,
} from './eververb-remove';

const OLD = 'mcp__plugin_tenjin_router__request';
const NEW = 'mcp__plugin_eververb_router__request';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'eververb-remove-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('agent definitions', () => {
  it("renames the router's tool in both lists, and only in the frontmatter", () => {
    const text = [
      '---',
      'name: researcher',
      `tools: Read, ${OLD}`,
      'disallowedTools:',
      `  - ${OLD.replace('request', 'approve')}`,
      '---',
      `The body mentions ${OLD} and keeps it.`,
      '',
    ].join('\n');
    const next = renameInAgent('a.md', text);
    expect(next).toBe(
      [
        '---',
        'name: researcher',
        `tools: Read, ${NEW}`,
        'disallowedTools:',
        `  - ${NEW.replace('request', 'approve')}`,
        '---',
        `The body mentions ${OLD} and keeps it.`,
        '',
      ].join('\n'),
    );
  });

  it('leaves a definition that does not name the router alone', () => {
    expect(renameInAgent('a.md', '---\nname: x\ntools: Read\n---\nbody\n')).toBeNull();
  });

  // A denial this cannot read exactly would be lost once Tenjin's tool is gone
  // and EverVerb's arrives under the new name: the move stops instead.
  it('refuses a frontmatter it cannot read exactly', () => {
    const text = `---\nname: x\ndisallowedTools: ${OLD}\ndisallowedTools: Bash\n---\n`;
    expect(() => renameInAgent('/u/agents/x.md', text)).toThrow(UnsafeRewrite);
  });
});

describe('permission rules', () => {
  it('renames allow, deny and ask rules, and keeps everything else', () => {
    const text = JSON.stringify({
      model: 'opus',
      permissions: {
        allow: [OLD, 'Bash(ls:*)'],
        deny: ['mcp__plugin_tenjin_router'],
        ask: [OLD],
        defaultMode: 'default',
      },
    });
    expect(JSON.parse(renameInSettings('s.json', text) ?? 'null')).toEqual({
      model: 'opus',
      permissions: {
        allow: [NEW, 'Bash(ls:*)'],
        deny: ['mcp__plugin_eververb_router'],
        ask: [NEW],
        defaultMode: 'default',
      },
    });
  });

  it('refuses a settings file that names the router and does not parse', () => {
    expect(() => renameInSettings('s.json', `{"permissions": {"deny": ["${OLD}"]`)).toThrow(
      UnsafeRewrite,
    );
  });
});

describe('renaming across the user and the projects', () => {
  it('writes every file, then undo puts each back as it was', async () => {
    const project = join(home, 'proj');
    await mkdir(join(home, '.claude', 'agents'), { recursive: true });
    await mkdir(join(project, '.claude'), { recursive: true });
    const agent = join(home, '.claude', 'agents', 'r.md');
    const settings = join(project, '.claude', 'settings.local.json');
    const agentText = `---\nname: r\ndisallowedTools: ${OLD}\n---\n`;
    const settingsText = JSON.stringify({ permissions: { deny: [OLD] } });
    await writeFile(agent, agentText);
    await writeFile(settings, settingsText);
    const written: RewrittenFile[] = [];

    await renameToolNames(home, [project], {}, join(home, 'backups'), async (f) => {
      written.push(f);
    });

    expect(await readFile(agent, 'utf8')).toContain(`disallowedTools: ${NEW}`);
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ permissions: { deny: [NEW] } });
    expect(written.map((f) => f.path).sort()).toEqual([agent, settings].sort());

    expect(await restoreToolNames(written)).toEqual([]);
    expect(await readFile(agent, 'utf8')).toBe(agentText);
    expect(await readFile(settings, 'utf8')).toBe(settingsText);
  });

  it('writes nothing when one file cannot be renamed safely, and names that file', async () => {
    await mkdir(join(home, '.claude', 'agents'), { recursive: true });
    const settings = join(home, '.claude', 'settings.json');
    const bad = join(home, '.claude', 'agents', 'bad.md');
    const settingsText = JSON.stringify({ permissions: { deny: [OLD] } });
    await writeFile(settings, settingsText);
    await writeFile(bad, `---\ntools: ${OLD}\ntools: Read\n---\n`);

    await expect(
      renameToolNames(home, [], {}, join(home, 'backups'), async () => undefined),
    ).rejects.toThrow(bad);
    expect(await readFile(settings, 'utf8')).toBe(settingsText);
  });

  it('writes nothing, and names the folder, when an agents folder is too big to check whole', async () => {
    const agents = join(home, '.claude', 'agents');
    await mkdir(agents, { recursive: true });
    // In batches: thousands of open files at once can pass a low file limit.
    for (let start = 0; start < MAX_ENTRIES; start += 100) {
      await Promise.all(
        Array.from({ length: Math.min(100, MAX_ENTRIES - start) }, (_, i) =>
          writeFile(join(agents, `a${start + i}.md`), '# none\n'),
        ),
      );
    }
    // Past the bound, a definition the scan never read could keep Tenjin's denial.
    await writeFile(join(agents, 'z-last.md'), `---\ndisallowedTools: ${OLD}\n---\n`);
    const settings = join(home, '.claude', 'settings.json');
    const settingsText = JSON.stringify({ permissions: { deny: [OLD] } });
    await writeFile(settings, settingsText);

    const renaming = renameToolNames(home, [], {}, join(home, 'backups'), async () => undefined);
    await expect(renaming).rejects.toThrow(TooManyAgentFiles);
    await expect(renaming).rejects.toThrow(`${agents} has more than ${MAX_ENTRIES} entries`);
    expect(await readFile(settings, 'utf8')).toBe(settingsText);
  });

  it('leaves a file the person changed since the rename as they left it', async () => {
    const settings = join(home, 'settings.json');
    await writeFile(settings, 'changed by the person');
    await writeFile(join(home, 'orig'), 'original');
    const left = await restoreToolNames([
      { path: settings, backup: join(home, 'orig'), written: 'not-this-hash' },
    ]);
    expect(left).toEqual([settings]);
    expect(await readFile(settings, 'utf8')).toBe('changed by the person');
  });
});

/**
 * TENJIN'S REMOVAL, through its own uninstall, against a `claude` that keeps
 * Claude Code's record as the real one does (`eververb-e2e-fakes.ts`): the
 * uninstall reads that record back to decide what went. POSIX only, as every
 * fake `claude` here is.
 */
describe.skipIf(process.platform === 'win32')("Tenjin's removal", () => {
  async function installed() {
    const fakes = await e2eFakes(join(home, 'fakes'), process.execPath);
    const dataDir = join(home, '.tenjin');
    const env = {
      PATH: fakes.bin,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      FAKE_STATE: fakes.state,
    } as NodeJS.ProcessEnv;
    const claude = (...args: string[]) =>
      execFileSync(join(fakes.bin, 'claude'), args, { env, cwd: home });
    claude('plugin', 'marketplace', 'add', resolve(import.meta.dirname, '../../hosts/claude'));
    claude('plugin', 'install', 'tenjin@tenjin', '--scope', 'user');
    await mkdir(join(dataDir, 'runtime'), { recursive: true });
    await writeFile(
      join(dataDir, 'runtime', 'state.json'),
      JSON.stringify({ current: { cli: '0.1.0-alpha.39', node: '24.0.0' } }),
    );
    await writeFile(join(dataDir, 'wallet.json'), '{"kept":true}');
    await writeFile(join(dataDir, 'installed-hosts.json'), JSON.stringify({ hosts: ['claude'] }));
    const bin = join(home, '.local', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'tenjin'), `#!/bin/sh\n# ${LAUNCHER_MARKER}\n`);
    const records = async () =>
      JSON.parse(
        await readFile(join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'),
      ) as { plugins: Record<string, unknown> };
    return { dataDir, env, bin, records, ctx: testCtx(dataDir) };
  }

  it('uninstalls the plugin and its marketplace and the launcher, and keeps the wallet and runtime', async () => {
    const { dataDir, env, bin, records, ctx } = await installed();
    expect(Object.keys((await records()).plugins)).toEqual(['tenjin@tenjin']);

    await removeTenjin(ctx, home, env);

    expect((await records()).plugins).toEqual({});
    const markets = JSON.parse(
      await readFile(join(home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(Object.keys(markets)).toEqual([]);
    expect(existsSync(join(bin, 'tenjin'))).toBe(false);
    // The backup: the wallet, and the runtime sessions still open run from.
    expect(await readFile(join(dataDir, 'wallet.json'), 'utf8')).toBe('{"kept":true}');
    expect(existsSync(join(dataDir, 'runtime', 'state.json'))).toBe(true);
  });

  it('fails, keeping the launcher, when Claude Code will not let the plugin go', async () => {
    const { env, bin, records, ctx } = await installed();
    await expect(
      removeTenjin(ctx, home, { ...env, FAKE_CLAUDE_FAIL: 'plugin uninstall' }),
    ).rejects.toThrow();
    expect(Object.keys((await records()).plugins)).toEqual(['tenjin@tenjin']);
    expect(existsSync(join(bin, 'tenjin'))).toBe(true);
  });
});
