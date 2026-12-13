import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  claudeWorkerConfigDir,
  claudeWorkerPrivatePaths,
  prepareClaudeWorkerSession,
  prepareClaudeWorkerTemp,
} from './claude-worker-session';
import { isSecretPath } from './model-worker-privacy';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ getSessionInfo: vi.fn() }));
const files = vi.hoisted(() => ({}) as Record<string, string>);
const links = vi.hoisted(() => ({}) as Record<string, string>);
/** The links in a folder, by name; each one's target is in `links`. */
const entries = vi.hoisted(() => ({}) as Record<string, string[]>);
const folders = vi.hoisted(() => new Set<string>());
vi.mock('node:fs/promises', () => ({
  realpath: async (path: string) => links[path] ?? path,
  readdir: async (path: string) =>
    (entries[path] ?? []).map((name) => ({ name, isSymbolicLink: () => true })),
  stat: async (path: string) => {
    if (folders.has(path)) return { isDirectory: () => true };
    if (path in files) return { isDirectory: () => false };
    throw Object.assign(new Error('absent'), { code: 'ENOENT' });
  },
  mkdtemp: async (prefix: string) => `${prefix}AbC123`,
  mkdir: async () => undefined,
  rm: async () => undefined,
  readFile: async (path: string) => {
    if (path in files) return files[path];
    throw Object.assign(new Error('absent'), { code: 'ENOENT' });
  },
}));
const id = '11111111-2222-4333-8444-555555555555';
beforeEach(() => {
  vi.clearAllMocks();
  for (const path of Object.keys(files)) delete files[path];
  for (const path of Object.keys(links)) delete links[path];
  for (const path of Object.keys(entries)) delete entries[path];
  folders.clear();
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(homedir(), '.claude'));
});
afterEach(() => vi.unstubAllEnvs());

it('keeps unowned calls ephemeral and binds only the exact owned SDK identity', async () => {
  expect(await prepareClaudeWorkerSession(undefined, '/repo')).toBeUndefined();
  const observe = vi.fn(async () => {});
  const session = await prepareClaudeWorkerSession({ sessionId: id, onSession: observe }, '/repo');
  expect(session?.query).toEqual({ sessionId: id });
  await expect(session?.bind('foreign')).rejects.toThrow(/session/);
  expect(observe).not.toHaveBeenCalled();
  await session?.bind(id);
  expect(observe).toHaveBeenCalledWith(id);
  expect(getSessionInfo).not.toHaveBeenCalled();
});

it('reopens only exact local SDK history from the owned workspace', async () => {
  vi.mocked(getSessionInfo).mockResolvedValue({ sessionId: id, cwd: '/repo' } as never);
  const session = await prepareClaudeWorkerSession({ resume: id, onSession: vi.fn() }, '/repo');
  expect(session?.query).toEqual({ resume: id });
  expect(getSessionInfo).toHaveBeenCalledWith(id, { dir: '/repo' });
  vi.mocked(getSessionInfo).mockResolvedValue(undefined);
  await expect(
    prepareClaudeWorkerSession({ resume: id, onSession: vi.fn() }, '/repo'),
  ).rejects.toThrow(/history is missing/);
  vi.mocked(getSessionInfo).mockResolvedValue({ sessionId: id, cwd: '/foreign' } as never);
  await expect(
    prepareClaudeWorkerSession({ resume: id, onSession: vi.fn() }, '/repo'),
  ).rejects.toThrow(/another workspace/);
});

it('rejects malformed or conflicting native identities without reading another session', async () => {
  for (const identity of [{ resume: '../other' }, { resume: id, sessionId: id }]) {
    await expect(
      prepareClaudeWorkerSession({ ...identity, onSession: vi.fn() }, '/repo'),
    ).rejects.toThrow();
  }
  expect(getSessionInfo).not.toHaveBeenCalled();
});

it('preserves native config override semantics and refuses mismatched relative stores', async () => {
  expect(claudeWorkerConfigDir('/repo', {})).toBe(join(homedir(), '.claude'));
  expect(claudeWorkerConfigDir('/repo', { CLAUDE_CONFIG_DIR: '' })).toBe('/repo');
  expect(claudeWorkerConfigDir('/repo', { CLAUDE_CONFIG_DIR: '.native' })).toBe('/repo/.native');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '.native');
  await expect(
    prepareClaudeWorkerSession({ resume: id, onSession: vi.fn() }, '/repo'),
  ).rejects.toThrow(/session store/);
  expect(getSessionInfo).not.toHaveBeenCalled();
});

it('protects an in-repository registry and credentials, and opens native history read-only', async () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/repo/native config');
  const protectedPaths = await claudeWorkerPrivatePaths('/repo/private', '/repo');
  expect(protectedPaths.paths).toEqual(
    expect.arrayContaining([
      '/repo/private',
      '/repo/native config/.credentials.json',
      '/repo/native config/.claude.json',
    ]),
  );
  // Session transcripts, memory and prompt history, as a native subagent reads them.
  for (const path of ['/repo/native config/projects', '/repo/native config/history.jsonl']) {
    expect(protectedPaths.readable).toContain(path);
    expect(protectedPaths.paths).not.toContain(path);
    expect(protectedPaths.deny).not.toContain(`Read(/${path}/**)`);
    expect(protectedPaths.deny).toContain(`Edit(/${path}/**)`);
  }
  expect(protectedPaths.deny).toContain('Read(//repo/private/**)');
  expect(protectedPaths.deny).toContain('Write(//repo/private/**)');
  expect(isSecretPath('/repo/native config/skills/example/SKILL.md', protectedPaths.paths)).toBe(
    false,
  );
});

it.each([
  [
    'the credentials file',
    '/repo/native config/history.jsonl',
    '/repo/native config/.credentials.json',
  ],
  ['a folder that holds protected files', '/repo/native config/projects', '/repo/native config'],
  ["EverVerb's own data folder", '/repo/native config/history.jsonl', '/repo/private/wallet.json'],
])('keeps an opened name closed when it is a link to %s', async (_label, name, target) => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/repo/native config');
  links[name] = target;
  const kept = await claudeWorkerPrivatePaths('/repo/private', '/repo');
  // Opening it by where it resolves would hand the worker the file the link points at.
  expect(kept.readable).not.toContain(name);
  expect(kept.readable).not.toContain(target);
  expect(kept.paths).toEqual(
    expect.arrayContaining([name, '/repo/native config/.credentials.json']),
  );
  expect(kept.deny).toContain(`Read(/${name})`);
  expect(kept.deny).toContain('Read(//repo/native config/.credentials.json)');
  // A link to somewhere that is not protected is still followed, as a dotfiles setup has it.
  links[name] = '/elsewhere/dotfiles/claude-history';
  const followed = await claudeWorkerPrivatePaths('/repo/private', '/repo');
  expect(followed.readable).toEqual(
    expect.arrayContaining([name, '/elsewhere/dotfiles/claude-history']),
  );
});

it('protects both declared config layers and secure storage without blocking their support files', async () => {
  const protectedPaths = await claudeWorkerPrivatePaths(
    '/repo/private',
    '/repo',
    {
      CLAUDE_CONFIG_DIR: '/repo/parent-profile',
      CODEX_HOME: '/repo/codex-profile',
    },
    {
      CLAUDE_CONFIG_DIR: '/repo/effective-profile',
      CLAUDE_SECURESTORAGE_CONFIG_DIR: '/repo/secure-store',
    },
  );
  for (const path of [
    '/repo/parent-profile/.credentials.json',
    '/repo/effective-profile/.claude.json',
    '/repo/parent-profile/.mcp.json',
    '/repo/parent-profile/mcp.json',
    '/repo/parent-profile/debug/session.txt',
    '/repo/secure-store/.credentials.json',
    '/repo/codex-profile/auth.json',
    '/repo/private/owned.json',
  ])
    expect(isSecretPath(path, protectedPaths.paths)).toBe(true);
  for (const path of [
    '/repo/parent-profile/agents/reviewer.md',
    '/repo/effective-profile/commands/check.md',
    '/repo/effective-profile/skills/example/settings.json',
    '/repo/parent-profile/projects/session.jsonl',
    '/repo/effective-profile/history.jsonl',
    '/repo/effective-profile/settings.json',
    '/repo/effective-profile/settings.local.json',
  ])
    expect(isSecretPath(path, protectedPaths.paths)).toBe(false);
});

it('opens the user settings files for reading, never for writing, whatever they hold', async () => {
  // The failure: a settings file that did not parse was closed, which a native subagent reads.
  files['/cfg/settings.json'] = JSON.stringify({ env: { API_TOKEN: 'v-Kq9xLm-1' } });
  files['/cfg/settings.local.json'] = '{ not json';
  const result = await claudeWorkerPrivatePaths('/repo/private', '/repo', {
    CLAUDE_CONFIG_DIR: '/cfg',
  });
  for (const file of ['/cfg/settings.json', '/cfg/settings.local.json']) {
    expect(result.readable).toContain(file);
    expect(result.paths).not.toContain(file);
    expect(result.deny).not.toContain(`Read(/${file})`);
    expect(result.deny).toContain(`Edit(/${file})`);
  }
});

it('lists the skill and plugin folders for a command that runs their scripts, unless one leads into a protected path', async () => {
  // The failure: an auto-mode worker was refused `node ~/.claude/skills/<skill>/scripts/x.mjs`,
  // which a native subagent runs, and so could do none of the skill's work.
  links['/cfg/plugins/cache'] = '/store/plugins';
  const result = await claudeWorkerPrivatePaths('/repo/private', '/repo', {
    CLAUDE_CONFIG_DIR: '/cfg',
  });
  expect(result.scripts).toEqual(
    expect.arrayContaining(['/cfg/skills', '/cfg/plugins/cache', '/store/plugins']),
  );
  // Never the plugins' own state, and nothing protected.
  expect(result.scripts).not.toContain('/cfg/plugins');
  for (const path of result.scripts) expect(isSecretPath(path, result.paths)).toBe(false);
  // A skills folder that is a link to the home folder would open every key file there.
  links['/cfg/skills'] = homedir();
  const linked = await claudeWorkerPrivatePaths('/repo/private', '/repo', {
    CLAUDE_CONFIG_DIR: '/cfg',
  });
  expect(linked.scripts).not.toContain('/cfg/skills');
  expect(linked.scripts).not.toContain(homedir());
  expect(linked.scripts).toContain('/cfg/plugins/cache');
});

it('opens the folder a linked skill leads to, and nothing for a link to a file, a protected path or a folder too wide', async () => {
  // The failure: a skill that `npx skills add` linked from ~/.agents/skills was closed to a
  // worker, its file tools included, while a native subagent reads and runs it.
  const link = (folder: string, name: string, target: string, isFolder = true) => {
    (entries[folder] ??= []).push(name);
    links[join(folder, name)] = target;
    if (isFolder) folders.add(target);
    else files[target] = '';
  };
  link('/cfg/skills', 'linked', '/agents/skills/linked');
  link('/cfg/skills', 'file', '/agents/skills/notes.md', false);
  link('/cfg/skills', 'home', homedir());
  link('/cfg/skills', 'keys', join(homedir(), '.ssh'));
  link('/cfg/skills', 'data', '/repo/private/skill');
  link('/cfg/skills', 'top', '/opt');
  link('/cfg/skills', 'root', '/');
  link('/cfg/skills', 'workspace', '/work');
  link('/cfg/plugins/cache', 'local', '/dev/plugins/local');
  const result = await claudeWorkerPrivatePaths(
    '/repo/private',
    '/repo',
    { CLAUDE_CONFIG_DIR: '/cfg' },
    {},
    { workingDirectories: ['/repo', '/work/repo'] },
  );
  expect(new Set(result.scriptTargets)).toEqual(
    new Set(['/agents/skills/linked', '/dev/plugins/local']),
  );
  expect(result.scripts).toEqual(expect.arrayContaining(result.scriptTargets));
  // Never the target's parent, a file, the home folder or a key folder.
  for (const path of [
    '/agents/skills',
    '/agents',
    '/agents/skills/notes.md',
    homedir(),
    join(homedir(), '.ssh'),
    '/repo/private/skill',
    '/opt',
    '/',
    '/work',
  ])
    expect(result.scripts, path).not.toContain(path);
});

it('reads the links of a skills folder that is itself a link, and opens no target too wide', async () => {
  links['/cfg/skills'] = '/dots/skills';
  folders.add('/dots/skills');
  entries['/dots/skills'] = ['linked'];
  links['/dots/skills/linked'] = '/agents/skills/linked';
  folders.add('/agents/skills/linked');
  const result = await claudeWorkerPrivatePaths('/repo/private', '/repo', {
    CLAUDE_CONFIG_DIR: '/cfg',
  });
  expect(new Set(result.scriptTargets)).toEqual(new Set(['/dots/skills', '/agents/skills/linked']));
  expect(result.scripts).toContain('/cfg/skills');
  // A skills folder that is a link to a folder one level below the root opens nothing there.
  links['/cfg/skills'] = '/srv';
  const wide = await claudeWorkerPrivatePaths('/repo/private', '/repo', {
    CLAUDE_CONFIG_DIR: '/cfg',
  });
  expect(wide.scripts).not.toContain('/srv');
  expect(wide.scripts).not.toContain('/cfg/skills');
  expect(wide.scriptTargets).toEqual([]);
});

it("opens every working directory's own .claude/settings.json for reading, never for writing", async () => {
  // The failure: a tracked project settings file was closed, which a native subagent reads.
  files['/repo/.claude/settings.json'] = JSON.stringify({ env: { DEPLOY_KEY: 'dk-Zq81-xY7w' } });
  files['/sibling/.claude/settings.json'] = '{ "env": ';
  const result = await claudeWorkerPrivatePaths(
    '/repo/private',
    '/repo',
    { CLAUDE_CONFIG_DIR: '/cfg' },
    {},
    {
      workingDirectories: ['/repo', '/sibling'],
      sources: [{ source: 'project', path: '/repo/.claude/settings.json' }],
    },
  );
  for (const file of ['/repo/.claude/settings.json', '/sibling/.claude/settings.json']) {
    expect(result.readable).toContain(file);
    expect(result.deny).not.toContain(`Read(/${file})`);
    expect(result.deny).toEqual(expect.arrayContaining([`Edit(/${file})`, `Write(/${file})`]));
  }
  // The local file and MCP config stay closed.
  for (const file of ['/repo/.claude/settings.local.json', '/repo/.mcp.json']) {
    expect(result.paths).toContain(file);
    expect(result.deny).toContain(`Read(/${file})`);
  }
});

it('protects exact native workspace and discovered source files without an ancestor scan or basename ban', async () => {
  const protectedPaths = await claudeWorkerPrivatePaths(
    '/repo/private',
    '/repo/child',
    {},
    {},
    {
      workingDirectories: ['/repo/child', '/sibling'],
      sources: [
        { source: 'project', path: '/repo/.claude/settings.json' },
        { source: 'local', path: '/custom/native-policy.json' },
      ],
    },
  );
  for (const file of [
    // Outside the working directories: closed, whatever it holds.
    '/repo/.claude/settings.json',
    '/repo/.claude/settings.local.json',
    '/repo/.mcp.json',
    '/repo/child/.mcp.json',
    '/sibling/.claude/settings.local.json',
    '/sibling/.mcp.json',
    '/custom/native-policy.json',
  ])
    expect(isSecretPath(file, protectedPaths.paths)).toBe(true);
  for (const file of [
    '/repo/child/settings.json',
    '/sibling/settings.json',
    '/custom/settings.json',
    '/repo/.claude/skills/example/settings.json',
    '/.mcp.json',
  ])
    expect(isSecretPath(file, protectedPaths.paths)).toBe(false);
});

// Another job's temp folder holds its commands' output and the files it wrote, as written.
it.skipIf(process.platform === 'win32')(
  "names every job's temp folder by each spelling of /tmp, for the sandbox to deny",
  async () => {
    links['/tmp'] = '/private/tmp';
    links['/tmp/eververb-job-AbC123'] = '/private/tmp/eververb-job-AbC123';
    const made = (await prepareClaudeWorkerTemp({}))!;
    expect(made.directory).toBe('/private/tmp/eververb-job-AbC123');
    const named = (path: string) =>
      made.others.some((glob) => glob.endsWith('*') && path.startsWith(glob.slice(0, -1)));
    for (const other of ['/tmp/eververb-job-Zz9Yy8', '/private/tmp/eververb-job-Zz9Yy8'])
      expect(named(other), other).toBe(true);
  },
);
