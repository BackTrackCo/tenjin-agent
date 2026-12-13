import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  renameInAgent,
  renameInSettings,
  renameToolNames,
  restoreToolNames,
  type RewrittenFile,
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
