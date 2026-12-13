import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KEYCHAIN_SERVICE } from '../lib/os-store';
import { passphraseBlobPath, passphraseBlobPathFor } from '../lib/paths';
import { writePassphraseRecord } from '../lib/passphrase-record';
import { createLocalWallet } from '../lib/wallet/local';
import { storeAccountFor } from '../router/accounts/ids';
import { writeVault } from '../router/accounts/vault';
import { memoryStores } from './bridge-test-utils';
import {
  copyData,
  copyProjectConfigs,
  copySecrets,
  type CreatedSecret,
  EVERVERB_SERVICE,
  isCopied,
  type ProjectCreated,
  removeProjectCopies,
  removeSecrets,
  REWRITES,
  rewriteAll,
} from './eververb-copy';

let root: string;
let from: string;
let to: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'eververb-copy-'));
  from = join(root, '.tenjin');
  to = join(root, '.eververb');
  await mkdir(from, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const put = async (rel: string, body = '{}') => {
  await mkdir(join(from, rel, '..'), { recursive: true });
  await writeFile(join(from, rel), body);
};
const rewrite = (name: string) => {
  const entry = REWRITES.find((r) => r.name === name);
  if (entry === undefined) throw new Error(`no rewrite named ${name}`);
  return entry.rewrite;
};

const ADDR = '0x1111111111111111111111111111111111111111';

describe('what the data copy leaves behind', () => {
  // Each of these is a failure if copied: a runtime EverVerb did not check, a
  // model channel already refunded, a rate counter, a lock another process holds,
  // the proof that Tenjin's plugin (not EverVerb's) loaded in a session.
  it.each([
    ['runtime/state.json'],
    ['eververb-move/journal.json'],
    ['update-check.json'],
    ['installed-hosts.json'],
    ['alive/plugin-loaded.json'],
    ['alive/0123456789abcdef0123456789abcdef'],
    [`router/fee/${ADDR}/model-routing/abc/client/c.json`],
    [`router/fee/${ADDR}/model-inference/abc/client/c.json`],
    ['model-jobs/job-1.pace.json'],
    ['config.json.lock'],
    ['spend.json.held'],
  ])('leaves %s behind', (rel) => {
    expect(isCopied(from, join(from, rel))).toBe(false);
  });

  // And each of these is a lost setting, wallet or deposit if left behind.
  it.each([
    ['config.json'],
    ['wallet.json'],
    ['spend.json'],
    ['passphrase-store.json'],
    [`router/fee/${ADDR}/client/0xchannel.json`],
    ['sources/acme.json'],
    ['model-jobs/job-1.json'],
  ])('copies %s', (rel) => {
    expect(isCopied(from, join(from, rel))).toBe(true);
  });

  it('copies the tree, without what stays behind, and rewrites its config', async () => {
    await put('wallet.json', '{"address":"x"}');
    await put(`router/fee/${ADDR}/client/0xc.json`, '{"balance":"5"}');
    await put(`router/fee/${ADDR}/model-routing/s/client/0xm.json`, '{}');
    await put('runtime/state.json');
    await put('config.json', JSON.stringify({ baseUrl: 'https://tenjin.sh' }));

    await copyData(from, to);

    expect(await readFile(join(to, 'wallet.json'), 'utf8')).toBe('{"address":"x"}');
    expect(await readFile(join(to, `router/fee/${ADDR}/client/0xc.json`), 'utf8')).toBe(
      '{"balance":"5"}',
    );
    expect(existsSync(join(to, `router/fee/${ADDR}/model-routing`))).toBe(false);
    expect(existsSync(join(to, 'runtime'))).toBe(false);
    expect(JSON.parse(await readFile(join(to, 'config.json'), 'utf8'))).toEqual({});
    // The original is the backup: unchanged.
    expect(JSON.parse(await readFile(join(from, 'config.json'), 'utf8'))).toEqual({
      baseUrl: 'https://tenjin.sh',
    });
  });

  it('never copies over an EverVerb folder that already exists', async () => {
    await mkdir(to);
    await writeFile(join(to, 'wallet.json'), 'theirs');
    await put('wallet.json', 'ours');
    await expect(copyData(from, to)).rejects.toThrow();
    expect(await readFile(join(to, 'wallet.json'), 'utf8')).toBe('theirs');
  });
});

describe('each persisted value that names Tenjin', () => {
  it('points a routing rule at the built-in source to EverVerb', () => {
    const before = {
      router: {
        policy: {
          block: [
            { kind: 'source', id: 'tenjin' },
            { kind: 'capability', id: 'tenjin' },
          ],
          prefer: [{ when: 'search', targets: [{ kind: 'source', id: 'tenjin' }] }],
        },
      },
    };
    expect(rewrite('routing rules that name the built-in source')(before)).toEqual({
      router: {
        policy: {
          block: [
            { kind: 'source', id: 'eververb' },
            { kind: 'capability', id: 'tenjin' },
          ],
          prefer: [{ when: 'search', targets: [{ kind: 'source', id: 'eververb' }] }],
        },
      },
    });
  });

  it("points a connected account's fallback to EverVerb's built-in source", () => {
    const before = { router: { sources: [{ id: 'acme', onRefusal: 'tenjin' }, { id: 'b' }] } };
    expect(rewrite("a connected account's fallback to the built-in source")(before)).toEqual({
      router: { sources: [{ id: 'acme', onRefusal: 'eververb' }, { id: 'b' }] },
    });
  });

  it("renames the discovered services' capability ids", () => {
    const before = {
      router: { policy: { block: [{ kind: 'capability', id: 'discovered:tenjin:abc' }] } },
      other: 'discovered:tenjin:kept',
    };
    expect(rewrite('capability ids of the services Tenjin discovered')(before)).toEqual({
      router: { policy: { block: [{ kind: 'capability', id: 'discovered:eververb:abc' }] } },
      other: 'discovered:tenjin:kept',
    });
  });

  it("drops Tenjin's own router address and keeps any other", () => {
    const drop = rewrite("Tenjin's router address");
    expect(drop({ baseUrl: 'https://tenjin.sh/', x: 1 })).toEqual({ x: 1 });
    expect(drop({ baseUrl: 'http://localhost:3000' })).toEqual({
      baseUrl: 'http://localhost:3000',
    });
  });

  it('leaves a config Tenjin cannot parse as it was', async () => {
    await mkdir(to);
    await writeFile(join(to, 'config.json'), '{not json');
    await rewriteAll(to);
    expect(await readFile(join(to, 'config.json'), 'utf8')).toBe('{not json');
  });
});

describe("the projects' router files", () => {
  const project = () => join(root, 'proj');

  it('copies both files with the rewrites, and ignores the local one in git too', async () => {
    const p = project();
    await mkdir(join(p, '.tenjin'), { recursive: true });
    await writeFile(
      join(p, '.tenjin', 'config.json'),
      JSON.stringify({ router: { policy: { block: [{ kind: 'source', id: 'tenjin' }] } } }),
    );
    await writeFile(join(p, '.tenjin', 'config.local.json'), '{"router":{}}');
    await writeFile(join(p, '.gitignore'), 'node_modules\n.tenjin/config.local.json\n');
    const created: ProjectCreated[] = [];

    await copyProjectConfigs([p], async (c) => void created.push(c));

    expect(JSON.parse(await readFile(join(p, '.eververb', 'config.json'), 'utf8'))).toEqual({
      router: { policy: { block: [{ kind: 'source', id: 'eververb' }] } },
    });
    expect(await readFile(join(p, '.eververb', 'config.local.json'), 'utf8')).toBe('{"router":{}}');
    expect(await readFile(join(p, '.gitignore'), 'utf8')).toBe(
      'node_modules\n.tenjin/config.local.json\n.eververb/config.local.json\n',
    );
    expect(existsSync(join(p, '.tenjin', 'config.json'))).toBe(true);

    // Undo takes back exactly what the copy made.
    await removeProjectCopies(created);
    expect(existsSync(join(p, '.eververb'))).toBe(false);
    expect(await readFile(join(p, '.gitignore'), 'utf8')).toBe(
      'node_modules\n.tenjin/config.local.json\n',
    );
  });

  it("stops rather than overwrite a project's own EverVerb settings", async () => {
    const p = project();
    await mkdir(join(p, '.tenjin'), { recursive: true });
    await mkdir(join(p, '.eververb'), { recursive: true });
    await writeFile(join(p, '.tenjin', 'config.json'), '{"router":{"a":1}}');
    await writeFile(join(p, '.eververb', 'config.json'), '{"router":{"b":2}}');
    await expect(copyProjectConfigs([p], async () => undefined)).rejects.toThrow(
      /already exists with other settings/,
    );
    expect(await readFile(join(p, '.eververb', 'config.json'), 'utf8')).toBe('{"router":{"b":2}}');
  });
});

describe('the keychain entries', () => {
  const PASS = 'correct-horse-battery-staple';

  it('copies a wallet passphrase to the eververb service, read back, and leaves the original', async () => {
    const stores = memoryStores();
    const { address } = await createLocalWallet(from, PASS);
    const account = address.toLowerCase();
    stores.set(KEYCHAIN_SERVICE, account, PASS);
    await writePassphraseRecord(from, account, { store: 'keychain', by: 'create' });
    const created: CreatedSecret[] = [];

    await copySecrets(from, to, {
      env: {},
      platform: 'darwin',
      exec: stores.exec,
      onCreated: async (s) => void created.push(s),
    });

    expect(stores.get(EVERVERB_SERVICE, account)).toBe(PASS);
    expect(stores.get(KEYCHAIN_SERVICE, account)).toBe(PASS);
    expect(created).toEqual([{ slot: 'wallet', account, store: 'keychain' }]);

    await removeSecrets(created, to, { env: {}, platform: 'darwin', exec: stores.exec });
    expect(stores.get(EVERVERB_SERVICE, account)).toBeUndefined();
    expect(stores.get(KEYCHAIN_SERVICE, account)).toBe(PASS);
  });

  it("moves the oldest wallets' shared entry under the wallet's own address, once it opens the wallet", async () => {
    const stores = memoryStores();
    const { address } = await createLocalWallet(from, PASS);
    stores.set(KEYCHAIN_SERVICE, 'wallet', PASS);

    await copySecrets(from, to, { env: {}, platform: 'darwin', exec: stores.exec });

    expect(stores.get(EVERVERB_SERVICE, address.toLowerCase())).toBe(PASS);
    expect(stores.get(EVERVERB_SERVICE, 'wallet')).toBeUndefined();
  });

  it.each([
    [PASS, true],
    ['another wallets passphrase', false],
  ])(
    "on Windows, copies the oldest wallets' shared DPAPI file under the wallet's own name only when it opens the wallet (%s)",
    async (inBlob, copied) => {
      const { address } = await createLocalWallet(from, PASS);
      await writeFile(passphraseBlobPath(from), `dpapi:${inBlob}`);
      // The data copy runs first, so EverVerb's folder is there.
      await mkdir(to, { recursive: true });
      // DPAPI's unprotect, as the PowerShell call answers it: the blob's secret.
      const exec = async (file: string, _args: string[], stdin?: string) => {
        expect(file).toBe('powershell.exe');
        return { stdout: `${(stdin ?? '').replace(/^dpapi:/, '')}\r\n`, stderr: '' };
      };

      await copySecrets(from, to, { env: {}, platform: 'win32', exec });

      const own = passphraseBlobPathFor(address.toLowerCase(), to);
      expect(existsSync(own)).toBe(copied);
      if (copied) expect(await readFile(own, 'utf8')).toBe(`dpapi:${PASS}`);
      // The original stays, as the backup.
      expect(await readFile(passphraseBlobPath(from), 'utf8')).toBe(`dpapi:${inBlob}`);
    },
  );

  it('never copies a shared entry that does not open this wallet', async () => {
    const stores = memoryStores();
    const { address } = await createLocalWallet(from, PASS);
    stores.set(KEYCHAIN_SERVICE, 'wallet', 'another wallets passphrase');

    await copySecrets(from, to, { env: {}, platform: 'darwin', exec: stores.exec });

    expect(stores.get(EVERVERB_SERVICE, address.toLowerCase())).toBeUndefined();
  });

  it("re-keys a connected account's key to EverVerb's data folder, with EverVerb's label", async () => {
    const stores = memoryStores();
    await writeVault(
      'acme',
      'Acme',
      {
        kind: 'key',
        mcpUrl: 'https://api.acme.test/mcp',
        connectedAt: '2026-12-01T00:00:00.000Z',
        state: 'ok',
        missingTools: [],
      },
      { apiKey: 'sk-test' },
      { dataDir: from, platform: 'linux', exec: stores.exec },
    );
    const before = stores.get(KEYCHAIN_SERVICE, storeAccountFor('acme', from));
    expect(before).toBeDefined();

    await copySecrets(from, to, { env: {}, platform: 'linux', exec: stores.exec });

    const account = storeAccountFor('acme', to);
    expect(stores.get(EVERVERB_SERVICE, account)).toBe(before);
    expect(stores.label(EVERVERB_SERVICE, account)).toBe('eververb account acme');
  });

  it('stops when EverVerb already holds another secret for the account', async () => {
    const stores = memoryStores();
    const { address } = await createLocalWallet(from, PASS);
    stores.set(KEYCHAIN_SERVICE, address.toLowerCase(), PASS);
    stores.set(EVERVERB_SERVICE, address.toLowerCase(), 'something else');

    await expect(
      copySecrets(from, to, { env: {}, platform: 'darwin', exec: stores.exec }),
    ).rejects.toThrow(/already holds another secret/);
    expect(stores.get(EVERVERB_SERVICE, address.toLowerCase())).toBe('something else');
  });

  it('stops when the keychain is locked, having written nothing', async () => {
    const stores = memoryStores();
    const { address } = await createLocalWallet(from, PASS);
    stores.set(KEYCHAIN_SERVICE, address.toLowerCase(), PASS);
    stores.lock(KEYCHAIN_SERVICE, address.toLowerCase());

    await expect(
      copySecrets(from, to, { env: {}, platform: 'darwin', exec: stores.exec }),
    ).rejects.toThrow(/did not answer/);
    expect(stores.keys().filter((k) => k.startsWith(`${EVERVERB_SERVICE}|`))).toEqual([]);
  });

  it('counts a copy that does not read back as created, so undo removes it', async () => {
    const stores = memoryStores();
    const { address } = await createLocalWallet(from, PASS);
    const account = address.toLowerCase();
    stores.set(KEYCHAIN_SERVICE, account, PASS);
    const created: CreatedSecret[] = [];
    // The write lands, and the read-back answers something else.
    const exec: typeof stores.exec = async (file, args, stdin, o) => {
      const out = await stores.exec(file, args, stdin, o);
      if (args[0] === '-i') stores.corrupt(EVERVERB_SERVICE, account, 'garbled');
      return out;
    };

    await expect(
      copySecrets(from, to, {
        env: {},
        platform: 'darwin',
        exec,
        onCreated: async (s) => void created.push(s),
      }),
    ).rejects.toThrow(/did not read back/);
    expect(created).toEqual([{ slot: 'wallet', account, store: 'keychain' }]);
  });
});
