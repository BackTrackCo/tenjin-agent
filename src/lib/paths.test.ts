import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../cli';
import { captureIo } from '../context-test-utils';
import { dataDir, runtimeDir } from './paths';
import { fakeRecord } from './wallet/test-support';

/**
 * EverVerb and Tenjin share one data dir, so one wallet: a Tenjin install's
 * `~/.tenjin` is EverVerb's with no copy. What belongs to the program, such as
 * the runtime, has EverVerb's own name inside it.
 */

let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'shared-data-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('TENJIN_DATA_DIR', '');
  // CI keeps the update check after the command offline.
  vi.stubEnv('CI', '1');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('the data dir EverVerb shares with Tenjin', () => {
  it('reads the wallet tenjin-cli wrote in ~/.tenjin and reports its address', async () => {
    const wallet = fakeRecord();
    await mkdir(join(home, '.tenjin'), { recursive: true, mode: 0o700 });
    await writeFile(join(home, '.tenjin', 'wallet.json'), `${JSON.stringify(wallet, null, 2)}\n`, {
      mode: 0o600,
    });
    const cap = captureIo();

    expect(await main(['wallet', 'show', '--json', '--no-qr'], cap.io)).toBe(0);
    expect((JSON.parse(cap.stdout()) as { data: { address: string } }).data.address).toBe(
      wallet.address,
    );
  });

  it("keeps EverVerb's runtime out of Tenjin's", () => {
    expect(runtimeDir(dataDir())).not.toBe(join(home, '.tenjin', 'runtime'));
  });
});
