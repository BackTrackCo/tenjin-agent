import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, writeFile, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Address } from 'viem';
import * as Keystore from 'ox/Keystore';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { CliError } from '../lib/errors';
import type { CommandContext } from '../context';
import { testCtx } from '../context-test-utils';
import type { WalletProvider } from '../lib/wallet';
import { StoreExecError, describeStoreLocation, type ExecFn } from '../lib/wallet/passphrase';
import { passphraseFilePathFor, passphraseRecordPath } from '../lib/paths';
import { readPassphraseRecord } from '../lib/passphrase-record';
import { NO_KEYRING_LINE, REPAIR_CLAUSE, REPAIR_IN_TERMINAL } from '../lib/wallet-unlock';
import { readUnlockRecord } from '../router/router-observation';
import { FUNDING_LINE, payerDir } from '../router/fee';

// Balance is the only path that hits the chain; mock the RPC read so the whole
// suite stays offline and deterministic. viem's key derivation stays real.
vi.mock('../lib/usdc', () => ({
  USDC_ADDRESS: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  getUsdcBalance: vi.fn(),
}));

// Records, for each sidecar write, whether wallet.json already existed: the
// sidecar must be written before the key is encrypted and committed.
const sidecarWrites = vi.hoisted(() => [] as Array<{ walletExisted: boolean }>);
vi.mock('../lib/passphrase-record', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/passphrase-record')>();
  const { existsSync } = await import('node:fs');
  const { join: joinPath } = await import('node:path');
  return {
    ...orig,
    writePassphraseRecord: async (...args: Parameters<typeof orig.writePassphraseRecord>) => {
      sidecarWrites.push({ walletExisted: existsSync(joinPath(args[0], 'wallet.json')) });
      return orig.writePassphraseRecord(...args);
    },
  };
});

// THE BALANCE IS READ THROUGH THE PUBLIC-RPC FALLBACK (`balanceReader`), which
// here asks the one per-RPC reader mocked above, so no test reads a chain.
vi.mock('../lib/usdc-balance', async (importOriginal) =>
  (await import('../lib/usdc-test-utils')).bridgedUsdcBalance(
    await importOriginal<typeof import('../lib/usdc-balance')>(),
  ),
);

import { getUsdcBalance } from '../lib/usdc';
import {
  REPAIR_DONE_LINE,
  findPassphraseExports,
  passphraseNote,
  runWalletBalance,
  runWalletCreate,
  runWalletRepair,
  runWalletShow,
  type WalletRepairData,
} from './wallet';

const mockedBalance = vi.mocked(getUsdcBalance);
const isWindows = process.platform === 'win32';
const PASSPHRASE = 'test-passphrase-123';

/** `security`'s "no such item" (exit 44), and a duplicate add (exit 45). */
const notFound = (): StoreExecError => new StoreExecError('security', { code: 44 });
const duplicate = (): StoreExecError => new StoreExecError('security', { code: 45 });
/** A keychain that never answers: every call is killed on its deadline. */
const silentKeychain: ExecFn = async () => {
  throw new StoreExecError('security', { killed: true, signal: 'SIGKILL' });
};
/**
 * The default for a create that only needs the env passphrase: a darwin
 * keychain that never answers, so the env secret is used as given and saved
 * nowhere (durable: false), exactly as before Q2. No test reaches a real
 * keychain or keyring.
 */
const offline = {
  passphrase: { platform: 'darwin' as NodeJS.Platform, isTTY: false, exec: silentKeychain },
};

let tmp: string;
let dataDir: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'eververb-wallet-'));
  // A nested, not-yet-created dir so the atomic writer creates it 0700 itself.
  dataDir = join(tmp, '.tenjin');
  mockedBalance.mockReset();
  // Encrypt via the env passphrase by default: deterministic, no keychain/TTY.
  vi.stubEnv('TENJIN_WALLET_PASSPHRASE', PASSPHRASE);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

function makeCtx(): CommandContext {
  return testCtx(dataDir, { timeout: 10000 });
}

async function catchCliError(p: Promise<unknown>): Promise<CliError> {
  try {
    await p;
  } catch (err) {
    return err as CliError;
  }
  throw new Error('expected a CliError to be thrown');
}

/** A human-mode context whose stdout reports a color terminal `columns` wide. */
function terminalCtx(opts: { columns?: number; json?: boolean; isTTY?: boolean } = {}) {
  const stdout = {
    write: () => true,
    columns: opts.columns ?? 80,
    hasColors: () => true,
  } as unknown as NodeJS.WritableStream;
  const ctx = makeCtx();
  return {
    ...ctx,
    flags: { ...ctx.flags, json: opts.json ?? false },
    io: { ...ctx.io, stdout, isTTY: opts.isTTY ?? true },
  };
}

const walletFile = () => join(dataDir, 'wallet.json');

/**
 * An in-memory macOS keychain behind the real `security` argv/stdin contract:
 * account -> passphrase entries, duplicate adds FAIL (matching the -U-less
 * add-generic-password), reads miss with an error. `writes` records every
 * `security -i` call for argv-hygiene assertions.
 */
function fakeKeychain(initial: Record<string, string> = {}): {
  exec: ExecFn;
  entries: Map<string, string>;
  writes: { args: string[]; stdin?: string }[];
} {
  const entries = new Map(Object.entries(initial));
  const writes: { args: string[]; stdin?: string }[] = [];
  const exec: ExecFn = async (file, args, stdin) => {
    expect(file).toBe('security');
    if (args[0] === 'default-keychain') return { stdout: '', stderr: '' };
    if (args[0] === '-i') {
      writes.push({ args, stdin });
      const m = stdin?.match(
        /^add-generic-password -s tenjin-cli -a (\S+) (?:-w '([^']*)'|-X ([0-9a-f]+))( -U)?\n$/,
      );
      if (!m) throw new Error(`unexpected security -i payload: ${String(stdin)}`);
      if (entries.has(m[1] as string) && m[4] === undefined) throw duplicate();
      entries.set(m[1] as string, m[2] ?? Buffer.from(m[3] as string, 'hex').toString('utf8'));
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'find-generic-password') {
      const value = entries.get(args[args.indexOf('-a') + 1] as string);
      if (value === undefined) throw notFound();
      return { stdout: `${value}\n`, stderr: '' };
    }
    if (args[0] === 'delete-generic-password') {
      if (!entries.delete(args[args.indexOf('-a') + 1] as string)) throw notFound();
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected security call: ${args.join(' ')}`);
  };
  return { exec, entries, writes };
}
const readStored = async () =>
  JSON.parse(await readFile(walletFile(), 'utf8')) as {
    schemaVersion: number;
    address: string;
    keystore: { version: number };
  };

/** Decrypt the on-disk wallet keystore with `passphrase` and return the address it derives. */
async function addressFromWalletFile(passphrase: string): Promise<string> {
  const rec = JSON.parse(await readFile(walletFile(), 'utf8')) as { keystore: Keystore.Keystore };
  const derived = await Keystore.toKeyAsync(rec.keystore, { password: passphrase });
  const key = Keystore.decrypt(rec.keystore, derived);
  return privateKeyToAccount(key).address;
}

/** A remote-style provider: describe() works, getSigner() must never be called by show/balance. */
function fakeRemoteProvider(
  address: Address,
  opts: { describeRejects?: boolean } = {},
): { provider: WalletProvider; getSigner: ReturnType<typeof vi.fn> } {
  const getSigner = vi.fn(async () => {
    throw new Error('getSigner must not be called by show/balance');
  });
  const provider: WalletProvider = {
    id: 'fake-remote',
    describe: async () => {
      if (opts.describeRejects) throw new Error('remote describe failed');
      return {
        address,
        provider: 'fake-remote',
        credentialSource: 'remote',
        policyEnforcement: 'provider',
      };
    },
    getSigner,
    // A remote provider has no local file: no path, no perms/shadow warnings.
    diagnostics: async () => ({ warnings: [] }),
  };
  return { provider, getSigner };
}

describe('runWalletCreate', () => {
  it.skipIf(isWindows)('writes a 0600 wallet file inside a 0700 dir', async () => {
    await runWalletCreate(makeCtx(), offline);
    expect((await stat(walletFile())).mode & 0o777).toBe(0o600);
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
  });

  it('stores an encrypted keystore v2 record and never the raw key', async () => {
    const res = await runWalletCreate(makeCtx(), offline);
    const address = (res.data as { address: string }).address;
    expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const stored = await readStored();
    expect(stored.schemaVersion).toBe(2);
    expect(stored.keystore.version).toBe(3);
    expect(stored.address).toBe(address);
    expect(res.data).toMatchObject({
      provider: 'local',
      policyEnforcement: 'client-only',
      keyStorage: 'encrypted (keystore v3, scrypt)',
      passphraseSource: 'env',
    });
    // The plaintext private key must never be written to disk.
    const raw = await readFile(walletFile(), 'utf8');
    expect(raw).not.toMatch(/0x[0-9a-f]{64}/i);
    expect(raw).not.toContain('privateKey');
  });

  it('emits the exact funding line', async () => {
    const res = await runWalletCreate(makeCtx(), offline);
    expect(res.humanLines).toContain(FUNDING_LINE);
  });

  it('reports that the key is stored encrypted', async () => {
    const res = await runWalletCreate(makeCtx(), offline);
    expect(res.humanLines?.some((l) => l.includes('keystore v3'))).toBe(true);
  });

  it('refuses to overwrite an existing wallet (WALLET_EXISTS, exit 3)', async () => {
    await runWalletCreate(makeCtx(), offline);
    const err = await catchCliError(runWalletCreate(makeCtx(), offline));
    expect(err.code).toBe('WALLET_EXISTS');
    expect(err.exitCode).toBe(3);
    expect(err.message).toContain(walletFile());
    // The explicit escape hatch is --replace, and the unrecoverable part is the
    // PASSPHRASE in the OS credential store — the error must name both rather
    // than pointing only at the keystore file.
    expect(err.fix).toContain('--replace');
    expect(err.fix).toContain('passphrase');
    expect(err.fix).toContain('credential store');
    expect(err.fix).toContain('stranded');
  });

  it('warns about env shadowing in both data and human lines', async () => {
    vi.stubEnv('TENJIN_WALLET_KEY', generatePrivateKey());
    const res = await runWalletCreate(makeCtx(), offline);
    const warnings = (res.data as { warnings: string[] }).warnings;
    expect(warnings.some((w) => w.includes('TENJIN_WALLET_KEY'))).toBe(true);
    expect(res.humanLines?.some((l) => l.includes('TENJIN_WALLET_KEY'))).toBe(true);
  });

  it('auto-generates and stores a per-address keychain passphrase on macOS when env is unset', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', ''); // clear the env passphrase
    const { exec, entries, writes } = fakeKeychain();
    const res = await runWalletCreate(makeCtx(), {
      passphrase: { platform: 'darwin', isTTY: false, exec },
    });
    const data = res.data as { address: string; passphraseSource: string };
    const account = data.address.toLowerCase();
    expect(data.passphraseSource).toBe('keychain');
    expect(res.humanLines?.some((l) => l.includes('keychain') && l.includes(account))).toBe(true);
    // Exactly one write, keyed by the NEW wallet's own address — no shared slot,
    // no -U update-in-place; the secret transits stdin, never argv.
    expect(writes).toHaveLength(1);
    const write = writes[0] as { args: string[]; stdin?: string };
    expect(write.args).toEqual(['-i']);
    expect(write.stdin).toContain(`-a ${account} `);
    // Check the command's own flags, not the whole stdin: the payload embeds a
    // real random base64url passphrase (the alphabet includes both `-` and `U`),
    // so a `.not.toContain('-U')` against the full string spuriously fails when
    // those two characters land adjacent inside the secret rather than in a flag.
    // Slicing off the quoted `-w` value keeps the check about the command shape.
    const flagsOnly = write.stdin?.split(` -w '`)[0] ?? '';
    expect(flagsOnly).not.toContain('-U');
    const stored = entries.get(account);
    expect(stored).toBeDefined();
    expect((stored as string).length).toBeGreaterThanOrEqual(32);
    expect(stored as string).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(write.args.some((a) => a.includes(stored as string))).toBe(false);
    expect(entries.size).toBe(1); // nothing else was written
  });

  // The operator's loss scenario from issue #32, now behind the explicit flag:
  // replacing archives the outgoing wallet instead of overwriting its passphrase.
  it('--replace archives the outgoing wallet: entry preserved, keystore parked, still decryptable', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    const { exec, entries } = fakeKeychain({ wallet: 'legacy-untouched-pass' });
    const opts = { passphrase: { platform: 'darwin' as NodeJS.Platform, isTTY: false, exec } };

    const firstRes = await runWalletCreate(makeCtx(), opts);
    const firstAddress = (firstRes.data as { address: string }).address;
    const firstAccount = firstAddress.toLowerCase();
    const firstPass = entries.get(firstAccount) as string;

    const secondRes = await runWalletCreate(makeCtx(), { ...opts, replace: true });
    const second = secondRes.data as {
      address: string;
      replaced?: { address: string; archivedWalletPath: string; passphrasePreserved: string };
    };
    expect(second.address.toLowerCase()).not.toBe(firstAccount);
    // The old entry survives byte-identical, the new wallet has its own entry,
    // and an unrelated legacy slot belonging to some other wallet is untouched.
    expect(entries.get(firstAccount)).toBe(firstPass);
    expect(entries.get(second.address.toLowerCase())).toBeDefined();
    expect(entries.get('wallet')).toBe('legacy-untouched-pass');
    // Exactly one wallet is active — the new one.
    expect((await readStored()).address).toBe(second.address);
    // The replaced wallet is reported: where its keystore went and that the
    // passphrase is preserved.
    expect(second.replaced).toMatchObject({ address: firstAddress, passphrasePreserved: 'store' });
    const archivedPath = join(dataDir, `wallet.${firstAccount}.json.bak`);
    expect(second.replaced?.archivedWalletPath).toBe(archivedPath);
    expect(
      secondRes.humanLines?.some((l) => l.includes(firstAddress) && l.includes('archived')),
    ).toBe(true);
    // The pinned recovery property: the ARCHIVED keystore still decrypts with the
    // PRESERVED entry, deriving the old address.
    const rec = JSON.parse(await readFile(archivedPath, 'utf8')) as {
      keystore: Keystore.Keystore;
    };
    const derived = await Keystore.toKeyAsync(rec.keystore, { password: firstPass });
    const key = Keystore.decrypt(rec.keystore, derived);
    expect(privateKeyToAccount(key).address).toBe(firstAddress);
  });

  it('--replace refuses (REFUSED) when the outgoing passphrase cannot be verified, changing nothing', async () => {
    // Wallet encrypted with the env passphrase, which is then lost; the keychain
    // holds a WRONG value under the wallet's account.
    const created = await runWalletCreate(makeCtx(), offline);
    const address = (created.data as { address: string }).address;
    const account = address.toLowerCase();
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    const { exec, entries } = fakeKeychain({ [account]: 'not-the-passphrase' });
    const before = await readFile(walletFile(), 'utf8');

    const err = await catchCliError(
      runWalletCreate(makeCtx(), {
        replace: true,
        passphrase: { platform: 'darwin', isTTY: false, exec },
      }),
    );
    expect(err.code).toBe('REFUSED');
    expect(err.exitCode).toBe(3);
    expect(err.message).toContain(address);
    // The switch never happened: same active wallet, no archive, store untouched.
    expect(await readFile(walletFile(), 'utf8')).toBe(before);
    await expect(stat(join(dataDir, `wallet.${account}.json.bak`))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(entries.size).toBe(1);
    expect(entries.get(account)).toBe('not-the-passphrase');
  });

  it('--replace re-keys a legacy shared slot under the outgoing address before switching', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    // Build a wallet, then relocate its generated passphrase into the legacy
    // shared slot — the exact layout of a pre-per-wallet install.
    const seed = fakeKeychain();
    const firstRes = await runWalletCreate(makeCtx(), {
      passphrase: { platform: 'darwin', isTTY: false, exec: seed.exec },
    });
    const firstAccount = (firstRes.data as { address: string }).address.toLowerCase();
    const pass = seed.entries.get(firstAccount) as string;
    // A pre-per-wallet install also predates the sidecar.
    await rm(passphraseRecordPath(dataDir));
    const { exec, entries } = fakeKeychain({ wallet: pass }); // legacy slot only

    const secondRes = await runWalletCreate(makeCtx(), {
      replace: true,
      passphrase: { platform: 'darwin', isTTY: false, exec },
    });
    const secondAccount = (secondRes.data as { address: string }).address.toLowerCase();
    // The legacy slot became the OLD wallet's own entry (the archive of record),
    // the new wallet wrote its own, and the shared slot is retired.
    expect(entries.get(firstAccount)).toBe(pass);
    expect(entries.has('wallet')).toBe(false);
    expect(entries.get(secondAccount)).toBeDefined();
    expect(entries.size).toBe(2);
  });

  it('--replace with the env passphrase archives the keystore and reports env as the durable copy', async () => {
    const firstRes = await runWalletCreate(makeCtx(), offline);
    const firstAddress = (firstRes.data as { address: string }).address;
    const secondRes = await runWalletCreate(makeCtx(), { ...offline, replace: true });
    const data = secondRes.data as {
      address: string;
      replaced?: { address: string; passphrasePreserved: string };
    };
    expect(data.replaced).toMatchObject({ address: firstAddress, passphrasePreserved: 'env' });
    expect((await readStored()).address).toBe(data.address);
    expect(secondRes.humanLines?.some((l) => l.includes('TENJIN_WALLET_PASSPHRASE'))).toBe(true);
    // The archived keystore still decrypts with the env passphrase.
    const rec = JSON.parse(
      await readFile(join(dataDir, `wallet.${firstAddress.toLowerCase()}.json.bak`), 'utf8'),
    ) as { keystore: Keystore.Keystore };
    const derived = await Keystore.toKeyAsync(rec.keystore, { password: PASSPHRASE });
    const key = Keystore.decrypt(rec.keystore, derived);
    expect(privateKeyToAccount(key).address).toBe(firstAddress);
  });

  // The post-rename window from the review: every fallible step of the
  // replacement (passphrase store included) must run BEFORE the old keystore
  // moves, so a failure leaves the OLD wallet active, visible, and untouched.
  it('a failure while preparing the replacement leaves the old wallet active (no park, no loss)', async () => {
    const created = await runWalletCreate(makeCtx(), offline); // env passphrase
    const address = (created.data as { address: string }).address;
    const account = address.toLowerCase();
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    // A store that can READ (the old wallet's entry is there) but cannot WRITE:
    // the archive half succeeds, then preparing the new wallet's passphrase fails.
    const entries = new Map<string, string>([[account, PASSPHRASE]]);
    const exec: ExecFn = async (file, args) => {
      expect(file).toBe('security');
      if (args[0] === 'find-generic-password') {
        const value = entries.get(args[args.indexOf('-a') + 1] as string);
        if (value === undefined) throw notFound();
        return { stdout: `${value}\n`, stderr: '' };
      }
      // Anything else (the probe included) is refused: the store can serve the
      // outgoing wallet but cannot take the new one.
      throw new StoreExecError('security', {
        code: 51,
        stderr: 'User interaction is not allowed.',
      });
    };
    const before = await readFile(walletFile(), 'utf8');

    const err = await catchCliError(
      runWalletCreate(makeCtx(), {
        replace: true,
        passphrase: { platform: 'darwin', isTTY: false, exec },
      }),
    );
    expect(err.code).toBe('REFUSED'); // the new wallet's passphrase had nowhere durable to go
    // The old wallet never moved: still the active wallet, no .bak, show still works.
    expect(await readFile(walletFile(), 'utf8')).toBe(before);
    await expect(stat(join(dataDir, `wallet.${account}.json.bak`))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await runWalletShow(makeCtx())).data).toMatchObject({ address });
  });

  it('--replace archives a prompt-entered passphrase to the store when its characters allow', async () => {
    const created = await runWalletCreate(makeCtx(), offline); // PASSPHRASE is base64url-safe
    const address = (created.data as { address: string }).address;
    const account = address.toLowerCase();
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    const { exec, entries } = fakeKeychain(); // both entries missing: resolution prompts
    const prompt = vi.fn(async (_label: string) => PASSPHRASE);

    const res = await runWalletCreate(makeCtx(), {
      replace: true,
      passphrase: { platform: 'darwin', isTTY: true, exec, prompt },
    });
    const data = res.data as {
      replaced?: { address: string; passphrasePreserved: string; unarchivedReason?: string };
    };
    // Q1 (decision 6): the only prompt is for the OUTGOING wallet, by its address;
    // the new wallet's secret is generated, never asked for.
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]?.[0]).toContain(address);
    expect((res.data as { passphraseOrigin: string }).passphraseOrigin).toBe('generated');
    expect(data.replaced).toMatchObject({ address, passphrasePreserved: 'store' });
    expect(data.replaced?.unarchivedReason).toBeUndefined();
    // The typed passphrase was archived under the OLD wallet's own account.
    expect(entries.get(account)).toBe(PASSPHRASE);
  });

  it('--replace names the keychain character gate when a typed passphrase cannot be archived', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', 'pässwörd typed');
    const created = await runWalletCreate(makeCtx(), offline);
    const address = (created.data as { address: string }).address;
    const account = address.toLowerCase();
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    const { exec, entries } = fakeKeychain();
    const prompt = vi.fn(async () => 'pässwörd typed');

    const res = await runWalletCreate(makeCtx(), {
      replace: true,
      passphrase: { platform: 'darwin', isTTY: true, exec, prompt },
    });
    const data = res.data as {
      replaced?: { passphrasePreserved: string; unarchivedReason?: string };
    };
    expect(data.replaced).toMatchObject({
      passphrasePreserved: 'unarchived',
      unarchivedReason: 'rejected-characters',
    });
    // The message blames the keychain's character gate, not a missing store.
    const line = res.humanLines?.find((l) => l.includes('NOT archived'));
    expect(line).toContain('printable ASCII');
    expect(line).not.toContain('no OS credential store');
    // Nothing was written under the old account; the keystore was still parked.
    expect(entries.has(account)).toBe(false);
    await expect(
      readFile(join(dataDir, `wallet.${account}.json.bak`), 'utf8'),
    ).resolves.toBeTruthy();
  });

  it('headless Linux with no keyring saves a generated passphrase to the 0600 file (S4)', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    const exec: ExecFn = async () => {
      throw new StoreExecError('secret-tool', { code: 'ENOENT', enoent: true });
    };
    const res = await runWalletCreate(makeCtx(), {
      passphrase: { platform: 'linux', isTTY: false, exec },
    });
    const data = res.data as { address: string; passphraseSource: string; passphraseNote: string };
    const path = describeStoreLocation('file', data.address.toLowerCase(), dataDir);
    expect(data.passphraseSource).toBe('file');
    expect(data.passphraseNote).toBe(NO_KEYRING_LINE(path));
    expect(res.humanLines).toContain(NO_KEYRING_LINE(path));
    const secret = await readFile(
      passphraseFilePathFor(data.address.toLowerCase(), dataDir),
      'utf8',
    );
    expect(await addressFromWalletFile(secret)).toBe(data.address);
  });

  // Serialized by the create lock: the loser blocks until the winner commits, then
  // trips the exclusive pre-check and surfaces WALLET_EXISTS — never a clobber. The
  // exclusive write stays the final authority for the single-process crash window.
  it('two concurrent creates: one wins, the other is WALLET_EXISTS, no clobber', async () => {
    const ctx = makeCtx();
    const results = await Promise.allSettled([
      runWalletCreate(ctx, offline),
      runWalletCreate(ctx, offline),
    ]);
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(((losers[0] as PromiseRejectedResult).reason as CliError).code).toBe('WALLET_EXISTS');
    const winner = (winners[0] as PromiseFulfilledResult<{ data: { address: string } }>).value.data;
    expect((await readStored()).address).toBe(winner.address);
  });

  // The store-write race the lock actually closes: with NO env passphrase each racer
  // auto-generates a distinct passphrase and persists it to the (shared, last-writer-
  // wins) OS store BEFORE the no-clobber file write. Unserialized, the store could end
  // up holding the LOSER's passphrase while the winner's wallet is on disk — orphaning
  // the wallet from any passphrase that decrypts it. The lock forces one full create at
  // a time, so the store's final passphrase must decrypt the written wallet.
  it('two concurrent creates without env: the stored passphrase decrypts the winner wallet', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', ''); // clear env; force the OS-store path

    // One shared fake "OS store" (a macOS keychain), last-writer-wins across both
    // racers; each racer gets its OWN recording exec so we can see who actually stored.
    const keychain: { value: string | null } = { value: null };
    const storedByCall: string[] = [];
    const makeExec = (): ExecFn => async (file, args, stdin) => {
      expect(file).toBe('security');
      if (args[0] === '-i') {
        // Write: the generated passphrase arrives on stdin, never argv.
        const pass = stdin?.match(/-w '([^']+)'/)?.[1];
        expect(pass).toBeDefined();
        storedByCall.push(pass as string);
        keychain.value = pass as string; // last store-writer wins the shared store
        return { stdout: '', stderr: '' };
      }
      // Read (find-generic-password -w): serve the shared store's current value.
      return { stdout: keychain.value !== null ? `${keychain.value}\n` : '', stderr: '' };
    };
    const run = () =>
      runWalletCreate(makeCtx(), {
        passphrase: { platform: 'darwin', isTTY: false, exec: makeExec() },
      });

    const results = await Promise.allSettled([run(), run()]);
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(((losers[0] as PromiseRejectedResult).reason as CliError).code).toBe('WALLET_EXISTS');

    // The lock means only the winner ever reached passphrase generation + store; the
    // loser blocked, then exited WALLET_EXISTS without generating or storing anything.
    expect(storedByCall).toHaveLength(1);

    const winner = (
      winners[0] as PromiseFulfilledResult<{
        data: { address: string; passphraseSource: string };
      }>
    ).value.data;
    expect(winner.passphraseSource).toBe('keychain');
    expect((await readStored()).address).toBe(winner.address);

    // The heart of the regression: the passphrase now sitting in the shared store must
    // decrypt the wallet that actually landed on disk (deriving its stored address).
    expect(keychain.value).not.toBeNull();
    const derived = await addressFromWalletFile(keychain.value as string);
    expect(derived.toLowerCase()).toBe(winner.address.toLowerCase());
  });
});

describe('runWalletCreate: where the passphrase went (Q2, S4)', () => {
  const GENERATED_KEYCHAIN = (a: string) =>
    `Passphrase saved to your macOS keychain (service tenjin-cli, account ${a}); signing will be transparent on this machine.`;
  const GENERATED_DPAPI = (a: string) =>
    `Passphrase saved to a DPAPI-encrypted per-wallet file (passphrase.${a}.dpapi), readable only by you on this Windows machine; signing will be transparent here.`;
  const GENERATED_KEYRING = (a: string) =>
    `Passphrase saved to your Linux keyring (Secret Service, service tenjin-cli, account ${a}); signing will be transparent on this machine.`;

  it("a generated keychain secret: the data fields, today's note, and the sidecar written before the wallet", async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    sidecarWrites.length = 0;
    const { exec } = fakeKeychain();
    const res = await runWalletCreate(makeCtx(), {
      passphrase: { platform: 'darwin', isTTY: false, exec },
    });
    const data = res.data as Record<string, unknown> & { address: string };
    const account = data.address.toLowerCase();
    expect(data).toMatchObject({
      passphraseSource: 'keychain',
      passphraseLocation: describeStoreLocation('keychain', account),
      passphraseOrigin: 'generated',
      passphraseDurable: true,
      passphraseNote: GENERATED_KEYCHAIN(account),
    });
    expect(res.humanLines).toContain(GENERATED_KEYCHAIN(account));
    expect(await readPassphraseRecord(dataDir, account)).toMatchObject({
      store: 'keychain',
      by: 'create',
    });
    expect(sidecarWrites).toEqual([{ walletExisted: false }]);
  });

  it('an env secret saved to the keychain says the variable is no longer needed', async () => {
    const { exec, entries } = fakeKeychain();
    const res = await runWalletCreate(makeCtx(), {
      passphrase: { platform: 'darwin', isTTY: false, exec },
    });
    const data = res.data as { address: string; passphraseNote: string; passphraseOrigin: string };
    const account = data.address.toLowerCase();
    expect(data.passphraseOrigin).toBe('env');
    expect(entries.get(account)).toBe(PASSPHRASE);
    expect(data.passphraseNote).toBe(
      `Passphrase from TENJIN_WALLET_PASSPHRASE saved to ${describeStoreLocation('keychain', account)}; Claude Code can unlock this wallet without the variable.`,
    );
  });

  it('--insecure-storage writes the 0600 file and says who can spend', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    const res = await runWalletCreate(makeCtx(), { ...offline, insecureStorage: true });
    const data = res.data as { address: string; passphraseNote: string; passphraseSource: string };
    const path = describeStoreLocation('file', data.address.toLowerCase(), dataDir);
    expect(data.passphraseSource).toBe('file');
    expect(data.passphraseNote).toBe(
      `Passphrase saved to ${path} (readable only by you). Anyone who can read that file and wallet.json can spend this wallet.`,
    );
  });

  it('an env secret no store answered for is not durable, and says how to fix it', async () => {
    const res = await runWalletCreate(makeCtx(), offline);
    const data = res.data as {
      passphraseNote: string;
      passphraseDurable: boolean;
      passphraseSource: string;
    };
    expect(data.passphraseSource).toBe('env');
    expect(data.passphraseDurable).toBe(false);
    expect(data.passphraseNote).toBe(
      'Encrypted with TENJIN_WALLET_PASSPHRASE only: the macOS keychain did not answer, so Claude Code can unlock this wallet only where that variable is set. Once it answers, run `eververb wallet repair` yourself (it asks for the passphrase in your terminal; never paste it into chat).',
    );
    await expect(stat(passphraseRecordPath(dataDir))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('every passphraseNote case, byte for byte', () => {
    const a = '0xab5801a7d398351b8be11c439e05c5b3259aec9b';
    const base = { passphrase: 'p', durable: true } as const;
    const note = (p: Parameters<typeof passphraseNote>[0]) => passphraseNote(p, a, dataDir);
    const path = describeStoreLocation('file', a, dataDir);
    expect(note({ ...base, source: 'keychain', origin: 'generated', location: 'x' })).toBe(
      GENERATED_KEYCHAIN(a),
    );
    expect(note({ ...base, source: 'dpapi', origin: 'generated', location: 'x' })).toBe(
      GENERATED_DPAPI(a),
    );
    expect(note({ ...base, source: 'secret-service', origin: 'generated', location: 'x' })).toBe(
      GENERATED_KEYRING(a),
    );
    expect(
      note({ ...base, source: 'file', origin: 'env', location: path, fileReason: 'no-keyring' }),
    ).toBe(NO_KEYRING_LINE(path));
    const fileFailed = note({
      passphrase: 'p',
      durable: false,
      source: 'env',
      origin: 'env',
      location: 'TENJIN_WALLET_PASSPHRASE',
      attempted: 'file',
    });
    expect(fileFailed).toBe(
      `Encrypted with TENJIN_WALLET_PASSPHRASE only: EverVerb could not save the passphrase to ${path}, so Claude Code can unlock this wallet only where that variable is set. Check that ${dirname(path)} is writable, then run \`eververb wallet repair\` yourself (it asks for the passphrase in your terminal; never paste it into chat).`,
    );
    expect(fileFailed).toContain(REPAIR_CLAUSE);
    expect(fileFailed.toLowerCase()).not.toContain('keychain');
    const osFailed = note({
      passphrase: 'p',
      durable: false,
      source: 'env',
      origin: 'env',
      location: 'TENJIN_WALLET_PASSPHRASE',
      attempted: 'secret-service',
    });
    expect(osFailed).toContain(REPAIR_CLAUSE);
    expect(osFailed).toContain('the Linux keyring did not answer');

    // A value the store refuses: the keychain answered, and repair would refuse it too.
    const rejected = note({
      passphrase: 'Passwört',
      durable: false,
      source: 'env',
      origin: 'env',
      location: 'TENJIN_WALLET_PASSPHRASE',
      attempted: 'keychain',
      notSaved: 'rejected-characters',
    });
    expect(rejected).toBe(
      'Encrypted with TENJIN_WALLET_PASSPHRASE only: the macOS keychain writer only stores printable ASCII passphrases, so Claude Code can unlock this wallet only where that variable is set. Keep it set in the environment Claude Code starts from.',
    );
    expect(rejected).not.toContain('did not answer');
    expect(rejected).not.toContain('eververb wallet repair');
    const fileRejected = note({
      passphrase: 'p\n',
      durable: false,
      source: 'env',
      origin: 'env',
      location: 'TENJIN_WALLET_PASSPHRASE',
      attempted: 'file',
      notSaved: 'rejected-characters',
    });
    expect(fileRejected).toContain('ends in a line break');
    expect(fileRejected).not.toContain('could not save');
    const conflict = note({
      passphrase: 'p',
      durable: false,
      source: 'env',
      origin: 'env',
      location: 'TENJIN_WALLET_PASSPHRASE',
      attempted: 'keychain',
      notSaved: 'conflict',
    });
    expect(conflict).toContain('already holds a different passphrase');
    expect(conflict).toContain(REPAIR_CLAUSE);
    expect(conflict).not.toContain('did not answer');
  });

  it('a sidecar write failure aborts the create with no wallet.json', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    await mkdir(passphraseRecordPath(dataDir), { recursive: true }); // a directory: the write fails
    const { exec } = fakeKeychain();
    await expect(
      runWalletCreate(makeCtx(), { passphrase: { platform: 'darwin', isTTY: false, exec } }),
    ).rejects.toBeTruthy();
    await expect(stat(walletFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('Q1: a plain create never calls the prompt, with or without a TTY', async () => {
    vi.stubEnv('TENJIN_WALLET_PASSPHRASE', '');
    for (const isTTY of [false, true]) {
      await rm(dataDir, { recursive: true, force: true });
      const prompt = vi.fn(async () => 'never');
      const { exec } = fakeKeychain();
      await runWalletCreate(terminalCtx({ isTTY, json: true }), {
        passphrase: { platform: 'darwin', isTTY, exec, prompt },
      });
      expect(prompt).not.toHaveBeenCalled();
    }
  });
});

describe('runWalletRepair', () => {
  /** A wallet encrypted with PASSPHRASE and saved nowhere (env only). */
  async function strandedWallet(): Promise<string> {
    const res = await runWalletCreate(makeCtx(), offline);
    return (res.data as { address: string }).address;
  }
  const noShellFiles = { home: '/nonexistent-home', readText: async () => null };

  it('saves the env passphrase that opens the wallet; data and lines in order; marks the unlock pending', async () => {
    const address = await strandedWallet();
    const account = address.toLowerCase();
    const { exec, entries } = fakeKeychain();
    const prompt = vi.fn(async () => 'never');
    const res = await runWalletRepair(terminalCtx(), {
      ...noShellFiles,
      env: { TENJIN_WALLET_PASSPHRASE: PASSPHRASE },
      passphrase: { platform: 'darwin', isTTY: true, exec, prompt },
    });
    const location = describeStoreLocation('keychain', account);
    const data: WalletRepairData = {
      address,
      passphraseStore: 'keychain',
      location,
      alreadySaved: false,
      replacedUnusableEntry: false,
      envOverride: { state: 'matches', exports: [] },
      restartRequired: true,
      next: REPAIR_DONE_LINE,
    };
    expect(res.data).toEqual(data);
    expect(res.humanLines).toEqual([
      `Wallet: ${address}`,
      'Passphrase verified: it opens this wallet.',
      `Saved to ${location}.`,
      'TENJIN_WALLET_PASSPHRASE in this shell matches; the saved copy is enough, so you can remove it.',
      REPAIR_DONE_LINE,
    ]);
    expect(prompt).not.toHaveBeenCalled();
    expect(entries.get(account)).toBe(PASSPHRASE);
    expect(await readUnlockRecord(dataDir, address)).toMatchObject({
      status: 'awaiting_confirmation',
    });
    expect(await readPassphraseRecord(dataDir, account)).toMatchObject({
      store: 'keychain',
      by: 'repair',
    });
  });

  it('a wrong variable in the shell: the prompt is used, and the export line is named', async () => {
    const address = await strandedWallet();
    const zshrc = [
      ...Array.from({ length: 11 }, (_, i) => `# line ${i + 1}`),
      'export TENJIN_WALLET_PASSPHRASE=nope',
    ].join('\n');
    const prompt = vi.fn(async (_label: string) => PASSPHRASE);
    const { exec } = fakeKeychain();
    const res = await runWalletRepair(terminalCtx(), {
      home: '/home/someone',
      readText: async (path) => (path === join('/home/someone', '.zshrc') ? zshrc : null),
      env: { TENJIN_WALLET_PASSPHRASE: 'the-wrong-one' },
      passphrase: { platform: 'darwin', isTTY: true, exec, prompt },
    });
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]?.[0]).toBe(`Passphrase for wallet ${address}: `);
    const data = res.data as WalletRepairData;
    expect(data.envOverride).toEqual({ state: 'wrong', exports: [{ file: '~/.zshrc', line: 12 }] });
    expect(res.humanLines).toContain(
      '! TENJIN_WALLET_PASSPHRASE is set in this shell but does not open this wallet. EverVerb now uses the saved passphrase, but remove the variable: `unset TENJIN_WALLET_PASSPHRASE`, and delete the export at ~/.zshrc:12.',
    );
    expect(res.humanLines?.at(-1)).toBe(REPAIR_DONE_LINE);
    expect(JSON.stringify(res)).not.toContain('nope');
  });

  it('no terminal and no usable variable: USAGE whose fix is exactly REPAIR_IN_TERMINAL (B1)', async () => {
    await strandedWallet();
    const err = await catchCliError(
      runWalletRepair(makeCtx(), {
        ...noShellFiles,
        env: {},
        passphrase: { platform: 'darwin', isTTY: false, exec: fakeKeychain().exec },
      }),
    );
    expect(err.code).toBe('USAGE');
    expect(err.exitCode).toBe(2);
    expect(err.fix).toBe(REPAIR_IN_TERMINAL);
    expect(`${err.message} ${err.fix}`).not.toContain('TENJIN_WALLET_PASSPHRASE=');
  });

  it('headless with a wrong variable and a saved passphrase that opens: names the variable, not USAGE', async () => {
    const address = await strandedWallet();
    const account = address.toLowerCase();
    const bashrc = ['# one', 'export TENJIN_WALLET_PASSPHRASE=the-wrong-one'].join('\n');
    const prompt = vi.fn(async () => 'never');
    const { exec } = fakeKeychain({ [account]: PASSPHRASE });
    const res = await runWalletRepair(makeCtx(), {
      home: '/home/someone',
      readText: async (path) => (path === join('/home/someone', '.bashrc') ? bashrc : null),
      env: { TENJIN_WALLET_PASSPHRASE: 'the-wrong-one' },
      passphrase: { platform: 'darwin', isTTY: false, exec, prompt },
    });
    expect(prompt).not.toHaveBeenCalled();
    const data = res.data as WalletRepairData;
    expect(data.alreadySaved).toBe(true);
    expect(data.passphraseStore).toBe('keychain');
    expect(data.envOverride).toEqual({
      state: 'wrong',
      exports: [{ file: '~/.bashrc', line: 2 }],
    });
    expect(res.humanLines).toContain(
      '! TENJIN_WALLET_PASSPHRASE is set in this shell but does not open this wallet. EverVerb now uses the saved passphrase, but remove the variable: `unset TENJIN_WALLET_PASSPHRASE`, and delete the export at ~/.bashrc:2.',
    );
    expect(JSON.stringify(res)).not.toContain('the-wrong-one');
    expect(JSON.stringify(res)).not.toContain(PASSPHRASE);
  });

  it('headless with a wrong variable and nothing saved that opens: USAGE naming the variable (B1)', async () => {
    const address = await strandedWallet();
    const err = await catchCliError(
      runWalletRepair(makeCtx(), {
        ...noShellFiles,
        env: { TENJIN_WALLET_PASSPHRASE: 'the-wrong-one' },
        passphrase: {
          platform: 'darwin',
          isTTY: false,
          exec: fakeKeychain({ [address.toLowerCase()]: 'also-wrong' }).exec,
        },
      }),
    );
    expect(err.code).toBe('USAGE');
    expect(err.message).toBe(
      'No passphrase to check: TENJIN_WALLET_PASSPHRASE is set but does not open this wallet, and no saved passphrase does.',
    );
    expect(err.fix).toBe(REPAIR_IN_TERMINAL);
    expect(JSON.stringify({ m: err.message, f: err.fix })).not.toContain('the-wrong-one');
  });

  it('a conflict from the store fails, and never prints the done line (S1)', async () => {
    await strandedWallet();
    let wrote = false;
    const inner = fakeKeychain();
    const exec: ExecFn = async (file, args, stdin, opts) => {
      if (args[0] === '-i') wrote = true;
      if (wrote && args[0] === 'find-generic-password')
        return { stdout: 'another-writer\n', stderr: '' };
      return inner.exec(file, args, stdin, opts);
    };
    const err = await catchCliError(
      runWalletRepair(makeCtx(), {
        ...noShellFiles,
        env: { TENJIN_WALLET_PASSPHRASE: PASSPHRASE },
        passphrase: { platform: 'darwin', isTTY: false, exec },
      }),
    );
    expect(err.code).toBe('REFUSED');
    expect(err.exitCode).not.toBe(0);
    expect(JSON.stringify({ message: err.message, fix: err.fix })).not.toContain(REPAIR_DONE_LINE);
    expect(await readUnlockRecord(dataDir, (await readStored()).address)).toBeNull();
  });

  it('with Secret Service absent, the saved line is exactly NO_KEYRING_LINE (S4)', async () => {
    const address = await strandedWallet();
    const exec: ExecFn = async () => {
      throw new StoreExecError('secret-tool', { code: 'ENOENT', enoent: true });
    };
    const res = await runWalletRepair(makeCtx(), {
      ...noShellFiles,
      env: { TENJIN_WALLET_PASSPHRASE: PASSPHRASE },
      passphrase: { platform: 'linux', isTTY: false, exec },
    });
    const path = describeStoreLocation('file', address.toLowerCase(), dataDir);
    expect(res.humanLines?.[2]).toBe(NO_KEYRING_LINE(path));
  });

  it('notes an TENJIN_WALLET_KEY that shadows the file', async () => {
    await strandedWallet();
    const res = await runWalletRepair(makeCtx(), {
      ...noShellFiles,
      env: { TENJIN_WALLET_PASSPHRASE: PASSPHRASE, TENJIN_WALLET_KEY: generatePrivateKey() },
      passphrase: { platform: 'darwin', isTTY: false, exec: fakeKeychain().exec },
    });
    expect(res.humanLines?.[0]).toBe(
      'TENJIN_WALLET_KEY is set and shadows the wallet file; repair fixes only the file wallet.',
    );
  });
});

describe('findPassphraseExports', () => {
  it('skips comments and numbers lines from 1', () => {
    expect(
      findPassphraseExports([
        {
          path: '~/.zshrc',
          text: 'export TENJIN_WALLET_PASSPHRASE=a\n  # export TENJIN_WALLET_PASSPHRASE=b\nexport OTHER=1\n',
        },
        {
          path: '~/.config/fish/config.fish',
          text: 'set -gx PATH x\nset -gx TENJIN_WALLET_PASSPHRASE c',
        },
        { path: '~/.profile', text: 'export TENJIN_WALLET_PASSPHRASE_OLD=d' },
      ]),
    ).toEqual([
      { file: '~/.zshrc', line: 1 },
      { file: '~/.config/fish/config.fish', line: 2 },
    ]);
  });
});

describe('runWalletShow', () => {
  it('returns the describe() shape plus custody posture from the file provider', async () => {
    const created = await runWalletCreate(makeCtx(), offline);
    const res = await runWalletShow(makeCtx());
    expect(res.data).toMatchObject({
      address: (created.data as { address: string }).address,
      provider: 'local',
      credentialSource: 'file',
      policyEnforcement: 'client-only',
      walletPath: walletFile(),
      keyStorage: 'encrypted (keystore v3, scrypt)',
      passphraseSource: 'TENJIN_WALLET_PASSPHRASE',
    });
  });

  it('lists archived (replaced) wallets as a recovery hint, not a wallet switcher', async () => {
    const firstRes = await runWalletCreate(makeCtx(), offline);
    const firstAccount = (firstRes.data as { address: string }).address.toLowerCase();
    const secondRes = await runWalletCreate(makeCtx(), { ...offline, replace: true });
    const res = await runWalletShow(makeCtx());
    const data = res.data as { address: string; archivedWallets?: string[] };
    // ONE active wallet — the new one; the archived address appears only as a
    // recovery listing.
    expect(data.address).toBe((secondRes.data as { address: string }).address);
    expect(data.archivedWallets).toEqual([firstAccount]);
    expect(res.humanLines?.some((l) => l.includes('Archived') && l.includes(firstAccount))).toBe(
      true,
    );
  });

  it('does not decrypt and never leaks a private key', async () => {
    await runWalletCreate(makeCtx(), offline);
    const res = await runWalletShow(makeCtx());
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('privateKey');
    expect(serialized).not.toContain('ciphertext');
    expect(serialized).not.toMatch(/0x[0-9a-f]{64}/i);
  });

  it('rejects a pre-encryption v1 wallet file with the recreate fix', async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      walletFile(),
      JSON.stringify({
        schemaVersion: 1,
        provider: 'local',
        address: privateKeyToAccount(generatePrivateKey()).address,
        privateKey: generatePrivateKey(),
        createdAt: new Date().toISOString(),
      }),
    );
    const err = await catchCliError(runWalletShow(makeCtx()));
    expect(err.code).toBe('WALLET_INVALID_KEY');
    expect(err.message).toContain('predates encrypted storage');
  });

  it.skipIf(isWindows)('warns when file permissions are not 0600', async () => {
    await runWalletCreate(makeCtx(), offline);
    await chmod(walletFile(), 0o644);
    const res = await runWalletShow(makeCtx());
    const warnings = (res.data as { warnings: string[] }).warnings;
    expect(warnings.some((w) => w.includes('permissions'))).toBe(true);
  });

  it('reports env credential source and shadow warning when env shadows the file', async () => {
    await runWalletCreate(makeCtx(), offline);
    vi.stubEnv('TENJIN_WALLET_KEY', generatePrivateKey());
    const res = await runWalletShow(makeCtx());
    const data = res.data as { credentialSource: string; warnings: string[] };
    expect(data.credentialSource).toBe('env');
    expect(data.warnings.some((w) => w.includes('shadows'))).toBe(true);
  });

  it('does not call getSigner and returns the provider posture (fake remote)', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider, getSigner } = fakeRemoteProvider(address);
    const res = await runWalletShow(makeCtx(), { provider });
    expect(res.data).toMatchObject({
      address,
      policyEnforcement: 'provider',
      provider: 'fake-remote',
    });
    expect(getSigner).not.toHaveBeenCalled();
  });

  it('draws the address QR under the Address line at a terminal, and the data is unchanged', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address);
    const res = await runWalletShow(terminalCtx(), { provider });
    const lines = res.humanLines ?? [];
    expect(lines[0]).toBe(`Address: ${address}`);
    expect(lines[20]).toBe('USDC on Base (eip155:8453)');
    expect(lines[21]).toBe('Key source: remote');
    expect(res.data).toEqual((await runWalletShow(makeCtx(), { provider })).data);
  });

  it.each([
    ['--json', { json: true }, {}],
    ['a pipe', { isTTY: false }, {}],
    ['--no-qr', {}, { qr: false }],
    ['a 36-column terminal', { columns: 36 }, {}],
  ])('prints no QR for %s', async (_label, ctxOpts, showOpts) => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address);
    const res = await runWalletShow(terminalCtx(ctxOpts), { provider, ...showOpts });
    expect(res.humanLines?.slice(0, 2)).toEqual([`Address: ${address}`, 'Key source: remote']);
  });

  it('normalizes a provider describe() rejection to PROVIDER_ERROR', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address, { describeRejects: true });
    const err = await catchCliError(runWalletShow(makeCtx(), { provider }));
    expect(err.code).toBe('PROVIDER_ERROR');
    expect(err.exitCode).toBe(1);
  });

  it('remote provider ignores a stale local wallet.json + env key (no contamination, no leak)', async () => {
    await runWalletCreate(makeCtx(), offline);
    await chmod(walletFile(), 0o644);
    vi.stubEnv('TENJIN_WALLET_KEY', generatePrivateKey());

    const remoteAddress = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(remoteAddress);
    const res = await runWalletShow(makeCtx(), { provider });

    const data = res.data as {
      address: string;
      walletPath?: string;
      keyStorage?: string;
      warnings: string[];
    };
    expect(data.address).toBe(remoteAddress);
    expect(data.walletPath).toBeUndefined();
    expect(data.keyStorage).toBeUndefined();
    expect(data.warnings).toEqual([]);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('privateKey');
    expect(serialized).not.toMatch(/0x[0-9a-f]{64}/i);
  });
});

describe('runWalletBalance', () => {
  it('does not ask to fund an empty wallet while its routing funds can pay another fee', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address);
    await new FileClientChannelStorage({ directory: payerDir(dataDir, address) }).set(
      `0x${'ab'.repeat(32)}`,
      { balance: '30000', chargedCumulativeAmount: '12000' },
    );
    mockedBalance.mockResolvedValue(0n);
    const res = await runWalletBalance(makeCtx(), { provider });
    expect(res.humanLines).toEqual([
      '  Balance   $0.00  low',
      '  Limits    $1.00 a call · $5.00 a day',
      '  Set aside about $0.018 for routing',
      '  Spent     about $0.012 on routing',
    ]);
  });

  it('returns dual-form money from the on-chain read', async () => {
    await runWalletCreate(makeCtx(), offline);
    mockedBalance.mockResolvedValue(250000n);
    const res = await runWalletBalance(makeCtx());
    expect((res.data as { balance: unknown }).balance).toEqual({ atomic: '250000', usd: '0.25' });
  });

  it("adds what the routing channel still holds, which is still the wallet owner's", async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address);
    await new FileClientChannelStorage({ directory: payerDir(dataDir, address) }).set(
      `0x${'ab'.repeat(32)}`,
      { balance: '250000', chargedCumulativeAmount: '9000' },
    );
    mockedBalance.mockResolvedValue(1_700_000n);
    const res = await runWalletBalance(makeCtx(), { provider });
    expect(res.data).toMatchObject({ routingCredit: { atomic: '241000', usd: '0.241' } });
    expect(res.humanLines).toEqual([
      '  Balance   $1.70',
      '  Limits    $1.00 a call · $5.00 a day',
      '  Set aside about $0.241 for routing',
      '  Spent     about $0.009 on routing',
    ]);
  });

  // Offers show no routing fee, so the routing total is where a person finds it:
  // the deposits sent less the credit left, over every channel file, no RPC read.
  it('totals what routing cost over every channel file, and says nothing with none', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address);
    mockedBalance.mockResolvedValue(1_000_000n);
    const none = await runWalletBalance(makeCtx(), { provider });
    expect(none.data).toMatchObject({ routingSpent: { atomic: '0' } });
    expect(none.humanLines).toEqual([
      '  Balance   $1.00',
      '  Limits    $1.00 a call · $5.00 a day',
    ]);
    const storage = new FileClientChannelStorage({ directory: payerDir(dataDir, address) });
    await storage.set(`0x${'ab'.repeat(32)}`, {
      balance: '50000',
      chargedCumulativeAmount: '50000',
    });
    await storage.set(`0x${'cd'.repeat(32)}`, {
      balance: '30000',
      chargedCumulativeAmount: '12000',
    });
    const several = await runWalletBalance(makeCtx(), { provider });
    expect(several.data).toMatchObject({
      routingCredit: { atomic: '18000' },
      routingSpent: { atomic: '62000', usd: '0.062' },
    });
    expect(several.humanLines).toContain('  Spent     about $0.062 on routing');
    expect(mockedBalance).toHaveBeenCalledTimes(2);
  });

  it('maps an RPC failure to RPC_ERROR with a config fix', async () => {
    await runWalletCreate(makeCtx(), offline);
    mockedBalance.mockRejectedValue(new Error('rpc down'));
    const err = await catchCliError(runWalletBalance(makeCtx()));
    expect(err.code).toBe('RPC_ERROR');
    expect(err.exitCode).toBe(1);
    expect(err.fix).toContain('eververb config set rpcUrl');
  });

  it('reads balance keylessly through a fake remote provider', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider, getSigner } = fakeRemoteProvider(address);
    mockedBalance.mockResolvedValue(1000000n);
    const res = await runWalletBalance(makeCtx(), { provider });
    expect((res.data as { balance: { usd: string } }).balance.usd).toBe('1');
    expect(res.humanLines).toEqual(['  Balance   $1.00', '  Limits    $1.00 a call · $5.00 a day']);
    expect(getSigner).not.toHaveBeenCalled();
  });

  it('says how to add funds at exactly $0, and only then', async () => {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const { provider } = fakeRemoteProvider(address);
    mockedBalance.mockResolvedValue(0n);
    const empty = await runWalletBalance(makeCtx(), { provider });
    expect(empty.humanLines).toEqual([
      '  Balance   $0.00  low',
      '  Limits    $1.00 a call · $5.00 a day',
      '',
      '  Add funds with `eververb fund`, or ask your agent.',
    ]);
    expect(empty.data).toMatchObject({ balance: { atomic: '0' }, low: true });
    mockedBalance.mockResolvedValue(5_000_000n);
    const funded = await runWalletBalance(makeCtx(), { provider });
    expect(funded.humanLines).toEqual([
      '  Balance   $5.00',
      '  Limits    $1.00 a call · $5.00 a day',
    ]);
    expect(funded.data).toMatchObject({
      low: false,
      limits: { maxAutoSpend: '1', sessionBudget: '5' },
    });
  });
});

describe('REPAIR_DONE_LINE', () => {
  it('says to start a new Claude Code session, the one restart instruction', () => {
    expect(REPAIR_DONE_LINE).toBe('Passphrase saved; start a new Claude Code session to verify.');
  });
});
