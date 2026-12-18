import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parentSessionTemp } from './claude-worker-session';

// A worker of a job-search run was refused the words file its parent had written to the
// parent session's scratchpad: the sandbox closes the shared temp root of every session.
const session = '11111111-2222-4333-8444-555555555555';
const other = '66666666-7777-4888-9999-000000000000';
let base: string;
let root: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'eververb-parent-temp-')));
  root = join(base, 'claude-root');
  await mkdir(root);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});
const find = (id: string | undefined, roots = [root]) => parentSessionTemp(id, { roots });

it.skipIf(process.platform === 'win32')(
  "finds the parent session's own folder and scratchpad by its id, and no other session's",
  async () => {
    const folder = join(root, '-Users-someone-repo', session);
    await mkdir(join(folder, 'scratchpad'), { recursive: true });
    await mkdir(join(root, '-Users-someone-repo', other, 'scratchpad'), { recursive: true });
    await mkdir(join(root, '-Users-someone-other', other, 'scratchpad'), { recursive: true });
    expect(await find(session)).toEqual({
      folders: [folder],
      scratchpads: [join(folder, 'scratchpad')],
    });
    // A session that has no folder yet gets nothing, and nothing is made.
    expect(await find('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')).toEqual({
      folders: [],
      scratchpads: [],
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'opens nothing for a session id that is not a UUID, so no name reaches outside its folder',
  async () => {
    await mkdir(join(root, 'project', session, 'scratchpad'), { recursive: true });
    for (const id of [undefined, '', '..', '*', `${session}/..`, `../${session}`])
      expect(await find(id), String(id)).toEqual({ folders: [], scratchpads: [] });
  },
);

it.skipIf(process.platform === 'win32')(
  "opens no other session's folder through a link at any step",
  async () => {
    // Another session's folder, which a link would hand over by the parent's id.
    const elsewhere = join(root, 'other-project', other);
    await mkdir(join(elsewhere, 'scratchpad'), { recursive: true });
    // A project folder that is a link.
    await mkdir(join(base, 'outside', session, 'scratchpad'), { recursive: true });
    await symlink(join(base, 'outside'), join(root, 'linked-project'));
    // A session folder that is a link.
    await mkdir(join(root, 'project-a'));
    await symlink(elsewhere, join(root, 'project-a', session));
    expect(await find(session)).toEqual({ folders: [], scratchpads: [] });
    // A scratchpad that is a link: the folder is the parent's own, the link opens nothing.
    const folder = join(root, 'project-b', session);
    await mkdir(folder, { recursive: true });
    await symlink(join(elsewhere, 'scratchpad'), join(folder, 'scratchpad'));
    expect(await find(session)).toEqual({ folders: [folder], scratchpads: [] });
    // A root that is a link.
    await symlink(root, join(base, 'root-link'));
    expect(await find(session, [join(base, 'root-link')])).toEqual({
      folders: [],
      scratchpads: [],
    });
    // A root that does not exist.
    expect(await find(session, [join(base, 'absent')])).toEqual({ folders: [], scratchpads: [] });
  },
);
