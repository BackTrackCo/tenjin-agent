import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import {
  osStoreByName,
  type DurableStore,
  type ExecFn,
  type OsStore,
  type SecretSlot,
} from '../lib/os-store';
import { readPassphraseRecord } from '../lib/passphrase-record';
import { isHeldLockName } from '../lib/held-lock';
import { passphraseBlobPath, passphraseBlobPathFor, sourcesDir } from '../lib/paths';
import { PRODUCTION_ORIGIN } from '../lib/production-origin';
import { openKeystore } from '../lib/wallet/local';
import { STORE_TIMEOUTS, walletSlot } from '../lib/wallet/passphrase';
import { readWalletRecord } from '../lib/wallet/store';
import { accountIdOfStore, storeAccountFor } from '../router/accounts/ids';
import { readVaultHeader, slotFor } from '../router/accounts/vault';

/**
 * THE MOVE TO EVERVERB, PART ONE: Tenjin's data, copied to `~/.eververb`, and
 * its keychain entries, copied to the `eververb` service. Nothing in
 * `~/.tenjin` or under `tenjin-cli` is changed: the originals are the backup.
 * Bridge code: "Rename the CLI to EverVerb" deletes `src/bridge` whole.
 */

/** The service EverVerb keeps its keychain and keyring entries under. */
export const EVERVERB_SERVICE = 'eververb';

/**
 * What stays in `~/.tenjin` only: Tenjin's runtime (a running session still
 * starts from it), the move's own records, the update-check cache, the hosts
 * record (EverVerb's install writes its own), and `alive/`: what Tenjin's
 * plugin wrote at each session start (`tenjin hook alive`), the per-session
 * markers and the stamp that says Tenjin's plugin loaded here. Copied, the
 * stamp would say EverVerb's had loaded before it ever did.
 */
const KEPT_BEHIND = new Set([
  'runtime',
  'eververb-move',
  'update-check.json',
  'installed-hosts.json',
  'alive',
]);
/**
 * The model channels' folders under `router/fee/<address>/`: refunded before
 * the move (`eververb-deposits.ts`), and opened again by EverVerb under its own
 * salt. The tool lane's channel, `router/fee/<address>/client/`, is copied: it
 * carries over.
 */
const MODEL_LANES = new Set(['model-routing', 'model-inference']);

/**
 * Whether `path`, under `from`, is copied: not kept behind, not a model
 * channel, not a subagent's rate counter (`model-jobs/*.pace.json`, no money),
 * and not a lock another process holds.
 */
export function isCopied(from: string, path: string): boolean {
  const rel = relative(from, path);
  if (rel === '') return true;
  const parts = rel.split(sep);
  const [top = ''] = parts;
  if (KEPT_BEHIND.has(top)) return false;
  if (top === 'router' && parts[1] === 'fee' && MODEL_LANES.has(parts[3] ?? '')) return false;
  const name = basename(path);
  if (top === 'model-jobs' && name.endsWith('.pace.json')) return false;
  return !name.endsWith('.lock') && !isHeldLockName(name);
}

/**
 * Copy `from` into `to`, a folder the move has just made (or makes here), then
 * rewrite what names Tenjin. Nothing already in `to` is overwritten.
 */
export async function copyData(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(from)) {
    const src = join(from, entry);
    if (!isCopied(from, src)) continue;
    await cp(src, join(to, entry), {
      recursive: true,
      filter: (path) => isCopied(from, path),
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
    });
  }
  await chmod(to, 0o700);
  await rewriteAll(to);
}

// ---------------------------------------------------------------------------
// The values that name Tenjin, rewritten in the copy
// ---------------------------------------------------------------------------

/**
 * ONE PERSISTED VALUE THAT NAMES TENJIN: which file under the data folder
 * holds it, and a pure rewrite of that file's JSON. Each entry has its own
 * test; add one here for each new value EverVerb reads under another name.
 */
export interface Rewrite {
  name: string;
  file: string;
  rewrite(json: unknown): unknown;
}

const TENJIN_SOURCE = 'tenjin';
const EVERVERB_SOURCE = 'eververb';
const DISCOVERED_TENJIN = 'discovered:tenjin:';
const DISCOVERED_EVERVERB = 'discovered:eververb:';

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `json` with `edit` applied to its `router` block, when it has one. */
function inRouter(json: unknown, edit: (router: JsonObject) => JsonObject): unknown {
  if (!isObject(json) || !isObject(json.router)) return json;
  return { ...json, router: edit(json.router) };
}

/** Every value under `v`, with `f` applied to each object, deepest first. */
function mapObjects(v: unknown, f: (o: JsonObject) => JsonObject): unknown {
  if (Array.isArray(v)) return v.map((x) => mapObjects(x, f));
  if (!isObject(v)) return v;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(v)) out[key] = mapObjects(value, f);
  return f(out);
}

/** Every string under `v`, with `f` applied. */
function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]));
}

export const REWRITES: readonly Rewrite[] = [
  {
    name: 'routing rules that name the built-in source',
    file: 'config.json',
    rewrite: (json) =>
      inRouter(json, (router) =>
        router.policy === undefined
          ? router
          : {
              ...router,
              policy: mapObjects(router.policy, (o) =>
                o.kind === 'source' && o.id === TENJIN_SOURCE ? { ...o, id: EVERVERB_SOURCE } : o,
              ),
            },
      ),
  },
  {
    name: "a connected account's fallback to the built-in source",
    file: 'config.json',
    rewrite: (json) =>
      inRouter(json, (router) =>
        Array.isArray(router.sources)
          ? {
              ...router,
              sources: router.sources.map((s: unknown) =>
                isObject(s) && s.onRefusal === TENJIN_SOURCE
                  ? { ...s, onRefusal: EVERVERB_SOURCE }
                  : s,
              ),
            }
          : router,
      ),
  },
  {
    name: 'capability ids of the services Tenjin discovered',
    file: 'config.json',
    rewrite: (json) =>
      inRouter(
        json,
        (router) =>
          mapStrings(router, (s) =>
            s.startsWith(DISCOVERED_TENJIN)
              ? DISCOVERED_EVERVERB + s.slice(DISCOVERED_TENJIN.length)
              : s,
          ) as JsonObject,
      ),
  },
  {
    // EverVerb's own default takes its place; any other router the person set stays.
    name: "Tenjin's router address",
    file: 'config.json',
    rewrite: (json) => {
      if (!isObject(json) || typeof json.baseUrl !== 'string') return json;
      if (!URL.canParse(json.baseUrl) || new URL(json.baseUrl).origin !== PRODUCTION_ORIGIN) {
        return json;
      }
      const rest = { ...json };
      delete rest.baseUrl;
      return rest;
    },
  },
];

/** Apply every {@link REWRITES} entry to the copy at `dir`. A file that is absent is skipped. */
export async function rewriteAll(
  dir: string,
  rewrites: readonly Rewrite[] = REWRITES,
): Promise<void> {
  const byFile = new Map<string, Rewrite[]>();
  for (const r of rewrites) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
  for (const [file, list] of byFile) {
    const path = join(dir, file);
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      continue;
    }
    // A file Tenjin itself cannot read is copied as it is, never guessed at.
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      continue;
    }
    const next = list.reduce((acc, r) => r.rewrite(acc), json);
    if (JSON.stringify(next) !== JSON.stringify(json)) {
      await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    }
  }
}

// ---------------------------------------------------------------------------
// The keychain and keyring entries
// ---------------------------------------------------------------------------

/** One entry this copy wrote under the `eververb` service: what a failed move removes. */
export interface CreatedSecret {
  slot: 'wallet' | 'vault';
  account: string;
  store: 'keychain' | 'secret-service';
}

export interface SecretCopyDeps {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** The store-CLI seam: tests answer `security` and `secret-tool` here. */
  exec?: ExecFn;
  /** Called after each entry is written and read back, before the next one. */
  onCreated?: (secret: CreatedSecret) => Promise<void>;
}

const ADDRESS = /^0x[0-9a-f]{40}$/;
const ARCHIVED = /^wallet\.(0x[0-9a-f]{40})\.json\.bak$/;

/** The platform's own keyed store, by name, or null where its entries are files the data copy carried. */
function platformStore(platform: NodeJS.Platform): 'keychain' | 'secret-service' | null {
  return platform === 'darwin' ? 'keychain' : platform === 'linux' ? 'secret-service' : null;
}

function moveError(message: string): Error {
  return new Error(message);
}

/**
 * Write `value` under `account` in `target`, then read it back. An entry that
 * already holds the same value is left as it is and not counted as created;
 * one that holds another value stops the move.
 */
async function put(
  target: OsStore,
  account: string,
  value: string,
  created: () => Promise<void>,
): Promise<void> {
  const read = { timeoutMs: STORE_TIMEOUTS.verifyReadMs };
  const before = await target.read(account, read);
  if (before.kind === 'hit') {
    if (before.value === value) return;
    throw moveError(`EverVerb's ${target.source} already holds another secret for ${account}`);
  }
  if (before.kind !== 'miss') {
    throw moveError(`EverVerb's ${target.source} could not be read: ${before.detail}`);
  }
  await target.store(account, value, { timeoutMs: STORE_TIMEOUTS.writeMs });
  const after = await target.read(account, read);
  if (after.kind !== 'hit' || after.value !== value) {
    // Counted all the same: a write that landed and reads back wrong is still ours to remove.
    await created();
    throw moveError(`the copy of ${account} in EverVerb's ${target.source} did not read back`);
  }
  await created();
}

/** Every wallet address the data folder names: the current wallet, the archived ones, the sidecar's. */
async function walletAddresses(dir: string): Promise<{ current: string | null; all: string[] }> {
  const current = (await readWalletRecord(dir).catch(() => null))?.address.toLowerCase() ?? null;
  const all = new Set<string>(current !== null ? [current] : []);
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = ARCHIVED.exec(name);
    if (m?.[1] !== undefined) all.add(m[1]);
  }
  try {
    const sidecar = JSON.parse(await readFile(join(dir, 'passphrase-store.json'), 'utf8')) as {
      wallets?: Record<string, unknown>;
    };
    for (const key of Object.keys(sidecar.wallets ?? {})) {
      if (ADDRESS.test(key.toLowerCase())) all.add(key.toLowerCase());
    }
  } catch {
    // No sidecar, or one Tenjin itself would not read: the wallets above are all there is.
  }
  return { current, all: [...all].sort() };
}

/**
 * Copy every wallet passphrase and connected-account key from `tenjin-cli` to
 * `eververb`, each read back. Entries kept as files (the DPAPI blobs, the 0600
 * passphrase files) came with the data copy; the one file EverVerb no longer
 * reads, the shared DPAPI blob of the oldest wallets, is copied under the
 * wallet's own name once it is shown to open that wallet.
 */
export async function copySecrets(from: string, to: string, deps: SecretCopyDeps): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const storeDeps = { platform, ...(deps.exec !== undefined ? { exec: deps.exec } : {}) };
  const name = platformStore(platform);
  const read = { timeoutMs: STORE_TIMEOUTS.verifyReadMs };
  const { current, all } = await walletAddresses(from);
  const keystore = current !== null ? (await readWalletRecord(from))?.keystore : undefined;
  const opens = async (value: string) =>
    current !== null &&
    keystore !== undefined &&
    (await openKeystore(keystore, current, value)) === 'ok';

  if (name === null) {
    // Windows: the legacy shared blob, under the current wallet's own name.
    if (platform === 'win32' && current !== null) {
      const own = passphraseBlobPathFor(current, to);
      const legacy = passphraseBlobPath(from);
      const hasOwn = await readFile(own).then(
        () => true,
        () => false,
      );
      const tenjin = osStoreByName(walletSlot({ env: deps.env, dir: from }), storeDeps, 'dpapi');
      const got = hasOwn ? null : await tenjin.read('wallet', read);
      if (got?.kind === 'hit' && (await opens(got.value))) await copyFile(legacy, own);
    }
    return;
  }

  const walletFrom = osStoreByName(walletSlot({ env: deps.env, dir: from }), storeDeps, name);
  const walletTo = osStoreByName(eververbWalletSlot(deps.env, to), everDeps(storeDeps), name);
  for (const address of all) {
    const record = await readPassphraseRecord(from, address);
    // A passphrase recorded in a file or a DPAPI blob came with the data copy.
    if (record !== null && record.store !== name) continue;
    const got = await walletFrom.read(address, read);
    const created = () =>
      deps.onCreated?.({ slot: 'wallet', account: address, store: name }) ?? Promise.resolve();
    if (got.kind === 'hit') {
      await put(walletTo, address, got.value, created);
      continue;
    }
    if (got.kind === 'locked') throw moveError(`Tenjin's ${name} did not answer: ${got.detail}`);
    if (got.kind === 'absent') {
      if (record !== null) throw moveError(`Tenjin's ${name} is not available: ${got.detail}`);
      continue;
    }
    // EverVerb never reads the shared slot of the oldest wallets, so the current
    // wallet's passphrase moves under its own address, once it opens the wallet.
    if (record === null && address === current) {
      const legacy = await walletFrom.read('wallet', read);
      if (legacy.kind === 'locked')
        throw moveError(`Tenjin's ${name} did not answer: ${legacy.detail}`);
      if (legacy.kind === 'hit' && (await opens(legacy.value))) {
        await put(walletTo, address, legacy.value, created);
      }
    }
  }

  for (const file of await readdir(sourcesDir(from)).catch(() => [] as string[])) {
    const id = /^(.+)\.json$/.exec(file)?.[1];
    if (id === undefined) continue;
    const header = await readVaultHeader(from, id).catch(() => null);
    if (header === null || header.store !== name) continue;
    const source = osStoreByName(slotFor(from), storeDeps, header.store as DurableStore);
    const got = await source.read(storeAccountFor(id, from), read);
    if (got.kind === 'locked' || got.kind === 'absent') {
      throw moveError(`Tenjin's ${name} did not answer for the account ${id}: ${got.detail}`);
    }
    // A vault whose key is gone is copied as it is: it was unusable in Tenjin too.
    if (got.kind === 'miss') continue;
    const account = storeAccountFor(id, to);
    const target = osStoreByName(eververbVaultSlot(to), everDeps(storeDeps), name);
    await put(
      target,
      account,
      got.value,
      () => deps.onCreated?.({ slot: 'vault', account, store: name }) ?? Promise.resolve(),
    );
  }
}

/** EverVerb's wallet entries: the same accounts, under its own label. */
function eververbWalletSlot(env: NodeJS.ProcessEnv, to: string): SecretSlot {
  return { ...walletSlot({ env, dir: to }), label: (account) => `eververb wallet ${account}` };
}

/** EverVerb's connected-account keys: the same accounts, under its own label. */
function eververbVaultSlot(to: string): SecretSlot {
  return { ...slotFor(to), label: (account) => `eververb account ${accountIdOfStore(account)}` };
}

function everDeps<T extends object>(deps: T): T & { service: string } {
  return { ...deps, service: EVERVERB_SERVICE };
}

/** Remove the entries a failed move wrote. Best effort: each is tried. */
export async function removeSecrets(
  created: readonly CreatedSecret[],
  to: string,
  deps: Pick<SecretCopyDeps, 'env' | 'platform' | 'exec'>,
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const storeDeps = {
    platform,
    service: EVERVERB_SERVICE,
    ...(deps.exec !== undefined ? { exec: deps.exec } : {}),
  };
  for (const secret of created) {
    const slot =
      secret.slot === 'wallet' ? eververbWalletSlot(deps.env, to) : eververbVaultSlot(to);
    await osStoreByName(slot, storeDeps, secret.store)
      .remove(secret.account, { timeoutMs: STORE_TIMEOUTS.writeMs })
      .catch(() => false);
  }
}

// ---------------------------------------------------------------------------
// The projects' own router files
// ---------------------------------------------------------------------------

/** What copying the projects' router files created: what a failed move takes away again. */
export interface ProjectCreated {
  file?: string;
  dir?: string;
  /** `added` is the exact text appended, so undo takes back that and nothing else. */
  gitignore?: { path: string; added: string };
}

const PROJECT_FILES = ['config.json', 'config.local.json'];
/** A project's `.gitignore` line that keeps Tenjin's router files out of git, and EverVerb's twin. */
const IGNORED: Record<string, string> = {
  '.tenjin/config.local.json': '.eververb/config.local.json',
  '/.tenjin/config.local.json': '/.eververb/config.local.json',
  '.tenjin/': '.eververb/',
  '/.tenjin/': '/.eververb/',
  '.tenjin': '.eververb',
  '/.tenjin': '/.eververb',
};

/**
 * Each project's `.tenjin/config.json` and `config.local.json`, copied to
 * `.eververb/` with the same rewrites as the data folder's config. The
 * `.tenjin` files stay as the backup. A `.gitignore` that keeps the Tenjin
 * files out of git gets the EverVerb line too, so a local config is never
 * committed. A file already at the EverVerb path with other content stops the
 * move: it is the person's, and nothing overwrites it.
 */
export async function copyProjectConfigs(
  projects: readonly string[],
  onCreated: (created: ProjectCreated) => Promise<void>,
): Promise<void> {
  for (const project of projects) {
    const from = join(project, '.tenjin');
    const to = join(project, '.eververb');
    let copiedAny = false;
    for (const file of PROJECT_FILES) {
      const raw = await readFile(join(from, file), 'utf8').catch(() => null);
      if (raw === null) continue;
      let text = raw;
      try {
        const json: unknown = JSON.parse(raw);
        const next = REWRITES.filter((r) => r.file === 'config.json').reduce(
          (acc, r) => r.rewrite(acc),
          json,
        );
        if (JSON.stringify(next) !== JSON.stringify(json))
          text = `${JSON.stringify(next, null, 2)}\n`;
      } catch {
        // A file Tenjin cannot read is copied as it is.
      }
      const target = join(to, file);
      const existing = await readFile(target, 'utf8').catch(() => null);
      if (existing !== null) {
        if (existing === text) continue;
        throw moveError(`${target} already exists with other settings`);
      }
      const made = await mkdir(to, { recursive: true });
      if (made !== undefined) await onCreated({ dir: to });
      await writeFile(target, text, { flag: 'wx', mode: 0o600 });
      await onCreated({ file: target });
      copiedAny = true;
    }
    if (copiedAny) await ignoreLikeTenjin(project, onCreated);
  }
}

async function ignoreLikeTenjin(
  project: string,
  onCreated: (created: ProjectCreated) => Promise<void>,
): Promise<void> {
  const path = join(project, '.gitignore');
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return;
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (const [tenjin, eververb] of Object.entries(IGNORED)) {
    if (!lines.includes(tenjin) || lines.includes(eververb)) continue;
    const added = `${text.length === 0 || text.endsWith('\n') ? '' : '\n'}${eververb}\n`;
    await writeFile(path, text + added);
    await onCreated({ gitignore: { path, added } });
    return;
  }
}

/** Undo: the project files and folders the copy created, and the `.gitignore` lines it added. */
export async function removeProjectCopies(created: readonly ProjectCreated[]): Promise<void> {
  for (const c of [...created].reverse()) {
    if (c.file !== undefined) await rm(c.file, { force: true }).catch(() => undefined);
    // Only a folder the copy made, and only once it is empty again.
    if (c.dir !== undefined) await rmdir(c.dir).catch(() => undefined);
    if (c.gitignore !== undefined) {
      const { path, added } = c.gitignore;
      const text = await readFile(path, 'utf8').catch(() => null);
      if (text?.endsWith(added)) {
        await writeFile(path, text.slice(0, -added.length)).catch(() => undefined);
      }
    }
  }
}
