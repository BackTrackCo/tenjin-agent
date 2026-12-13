import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { buildChannelConfig, computeChannelId } from '@x402/evm/batch-settlement/client';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { captureCtx } from '../context-test-utils';
import { writePassphraseRecord } from '../lib/passphrase-record';
import { checkReleaseProvenance } from '../lib/runtime-provenance';
import { createLocalWallet } from '../lib/wallet/local';
import { LAUNCHER_MARKER } from '../router/plugin-files';
import { eververbRegistry } from './bridge-test-utils';
import { e2eFakes } from './eververb-e2e-fakes';
import { EVERVERB_RELEASE, stageEververb } from './eververb-install';
import { runEververbMove } from './eververb-move';

/**
 * THE MOVE TO EVERVERB, END TO END, against a real `eververb` build and
 * nothing real on this machine. Skipped unless EVERVERB_E2E_TARBALL names an
 * `eververb` tarball (`npm pack` of the renamed CLI, carrying its pins under
 * `eververbRuntime`).
 *
 * It runs in a temporary HOME, with every tool the move or EverVerb's own
 * install starts replaced on PATH by a stateful fake (`eververb-e2e-fakes.ts`):
 * `claude`, `codex`, `security` and `secret-tool`. npm is the fetch seam
 * (`eververbRegistry`): the tarball, its metadata and npm's attestation shape
 * with EverVerb's release workflow, so the real provenance check runs on it.
 * The shipped CLI has no switch that skips that check, and this adds none.
 *
 *   pnpm build   # Tenjin's own build, for the undo path's `tenjin install`
 *   EVERVERB_E2E_TARBALL=/path/eververb-1.0.0.tgz \
 *     pnpm exec vitest run src/bridge/eververb-move.e2e.test.ts --maxWorkers=1
 *
 * Optional:
 *   EVERVERB_E2E_NODE      a Node binary of the version the tarball pins, when
 *                          the Node running vitest is another version
 *   EVERVERB_E2E_TENJIN_402, EVERVERB_E2E_EVERVERB_402
 *                          files holding the `payment-required` header each host
 *                          answers an unpaid routing call with, for the
 *                          carried-over deposit check below. Free to get:
 *     curl -s -D - -o /dev/null -X POST https://eververb.com/api/x402-router/route \
 *       -H 'content-type: application/json' --data '{"schemaVersion":1,"warm":true}' \
 *       | sed -n 's/^payment-required: //Ip' | tr -d '\r' > eververb.402
 *   EVERVERB_E2E_KEEP=1    keep the temporary HOME for a look afterwards
 *
 * EverVerb's own install and doctor run for real inside it, so they reach
 * eververb.com and the Base RPC for their free reads (reachability, balance).
 * Nothing is paid: the wallet is new and empty.
 */

const TARBALL = process.env.EVERVERB_E2E_TARBALL;
const PASS = 'e2e-passphrase-not-a-secret';
const PUBLISHED = '2026-12-01T00:00:00.000Z';

/** The tool lane's channel id for `address` on `terms`, as the SDK opens it (default salt). */
function toolLaneChannel(address: string, header: string): string {
  const required = decodePaymentRequiredHeader(header.trim());
  const option = required.accepts.find((a) => a.scheme === 'batch-settlement');
  if (option === undefined) throw new Error('no batch-settlement terms in the 402');
  const config = buildChannelConfig(
    {
      signer: { address },
      salt: `0x${'0'.repeat(64)}`,
    } as unknown as Parameters<typeof buildChannelConfig>[0],
    option as PaymentRequirements,
  );
  return computeChannelId(config, option.network).toLowerCase();
}

it.skipIf(TARBALL === undefined || process.platform === 'win32')(
  'moves a Tenjin install to EverVerb, with its wallet, settings, deposit and rules',
  async () => {
    const tarball = readFileSync(resolve(TARBALL!));
    const root = await mkdtemp(join(tmpdir(), 'eververb-e2e-'));
    const home = join(root, 'home');
    const dataDir = join(home, '.tenjin');
    const saved = { ...process.env };
    try {
      // The release under test: its version and the Node it pins.
      const unpacked = join(root, 'unpacked');
      await mkdir(unpacked);
      execFileSync('tar', ['-xzf', resolve(TARBALL!), '-C', unpacked, 'package/package.json']);
      const pkg = JSON.parse(await readFile(join(unpacked, 'package', 'package.json'), 'utf8'));
      expect(pkg.name).toBe('eververb');
      const pinned: string = pkg.eververbRuntime?.node?.version;
      expect(pinned, 'the tarball pins its Node under eververbRuntime').toMatch(/^\d+\.\d+\.\d+$/);
      const node =
        process.version === `v${pinned}` ? process.execPath : process.env.EVERVERB_E2E_NODE;
      if (node === undefined) {
        throw new Error(`set EVERVERB_E2E_NODE to a Node ${pinned} binary`);
      }

      // Every tool a child runs is a fake, first on PATH; the real ones are never reached.
      const fakes = await e2eFakes(root, process.execPath);
      for (const key of Object.keys(process.env)) {
        if (/^(TENJIN_|EVERVERB_|CLAUDE|CODEX|CI$)/.test(key)) delete process.env[key];
      }
      Object.assign(process.env, {
        HOME: home,
        USERPROFILE: home,
        PATH: [fakes.bin, dirname(node), '/usr/bin', '/bin'].join(delimiter),
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CODEX_HOME: join(home, '.codex'),
        FAKE_STATE: fakes.state,
      });
      expect(execFileSync('sh', ['-c', 'command -v security']).toString().trim()).toBe(
        join(fakes.bin, 'security'),
      );

      // TENJIN, AS AN UPDATED INSTALL LEAVES IT.
      // Its runtime, on the pinned Node (the move reuses that copy), and this build.
      const tenjinVersion = JSON.parse(
        readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'),
      ).version as string;
      const runtime = join(dataDir, 'runtime');
      await mkdir(join(runtime, 'node', pinned, 'bin'), { recursive: true });
      await symlink(node, join(runtime, 'node', pinned, 'bin', 'node'));
      await writeFile(
        join(runtime, 'node', pinned, '.complete'),
        JSON.stringify({ version: pinned }),
      );
      await mkdir(join(runtime, 'versions'), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, '..', '..'),
        join(runtime, 'versions', tenjinVersion),
      );
      await writeFile(
        join(runtime, 'state.json'),
        JSON.stringify({ current: { cli: tenjinVersion, node: pinned } }),
      );
      // Its wallet, the passphrase in the keychain, and its settings.
      const { address } = await createLocalWallet(dataDir, PASS);
      const account = address.toLowerCase();
      await fakes.setKeychain('tenjin-cli', account, PASS);
      await writePassphraseRecord(dataDir, account, { store: 'keychain', by: 'create' });
      await writeFile(join(dataDir, 'installed-hosts.json'), JSON.stringify({ hosts: ['claude'] }));
      // The routing deposit, on the channel tenjin.sh's terms make.
      const tenjin402 = saved.EVERVERB_E2E_TENJIN_402;
      const eververb402 = saved.EVERVERB_E2E_EVERVERB_402;
      const channelId =
        tenjin402 !== undefined
          ? toolLaneChannel(account, await readFile(tenjin402, 'utf8'))
          : `0x${'ab'.repeat(32)}`;
      const channelFile = join(dataDir, 'router', 'fee', account, 'client', `${channelId}.json`);
      const channel = JSON.stringify({
        chargedCumulativeAmount: '0',
        balance: '0',
        totalClaimed: '0',
      });
      await mkdir(dirname(channelFile), { recursive: true });
      await writeFile(channelFile, channel);
      // Its Claude Code plugin, through the fake's own install.
      execFileSync('claude', [
        'plugin',
        'marketplace',
        'add',
        resolve(import.meta.dirname, '..', '..', 'hosts', 'claude'),
      ]);
      execFileSync('claude', ['plugin', 'install', 'tenjin@tenjin', '--scope', 'user']);
      // Its launcher, and the person's own rules for its tools.
      await mkdir(join(home, '.local', 'bin'), { recursive: true });
      await writeFile(join(home, '.local', 'bin', 'tenjin'), `#!/bin/sh\n# ${LAUNCHER_MARKER}\n`);
      await mkdir(join(home, '.claude', 'agents'), { recursive: true });
      await writeFile(
        join(home, '.claude', 'agents', 'reviewer.md'),
        '---\nname: reviewer\ndisallowedTools: mcp__plugin_tenjin_router__request\n---\nReview.\n',
      );
      await writeFile(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { deny: ['mcp__plugin_tenjin_router__request'] } }),
      );

      // THE MOVE, as `tenjin update` run by hand starts it.
      const registry = eververbRegistry({ version: pkg.version, tarball, publishedAt: PUBLISHED });
      const { ctx } = captureCtx(dataDir, { timeout: 30_000 });
      const result = await runEververbMove(ctx, 'manual', {
        env: process.env,
        homeDir: home,
        steps: {
          latest: async () => pkg.version,
          preflight: async (v) => {
            await checkReleaseProvenance(v, {
              timeoutMs: 30_000,
              fetchImpl: registry,
              release: EVERVERB_RELEASE,
            });
          },
          stage: (r, tenjinRoot, v) => stageEververb(r, tenjinRoot, v, { fetchImpl: registry }),
        },
      });
      expect(result).toEqual({ outcome: 'moved' });

      // EverVerb has the wallet, the passphrase (read back), the settings and the deposit.
      const everDir = join(home, '.eververb');
      expect(await readFile(join(everDir, 'wallet.json'), 'utf8')).toBe(
        await readFile(join(dataDir, 'wallet.json'), 'utf8'),
      );
      expect((await fakes.keychain())[`eververb|${account}`]).toBe(PASS);
      const carried = join(everDir, 'router', 'fee', account, 'client', `${channelId}.json`);
      expect(await readFile(carried, 'utf8')).toBe(channel);
      // eververb.com's terms make the same channel, so EverVerb keeps spending that deposit.
      if (tenjin402 !== undefined && eververb402 !== undefined) {
        expect(toolLaneChannel(account, await readFile(eververb402, 'utf8'))).toBe(channelId);
      }

      // EverVerb is set up, and Tenjin is not; its data and runtime stay as the backup.
      const calls = await fakes.claudeCalls();
      const installed = calls.findIndex((c) =>
        c.startsWith('plugin install eververb@eververb-cli'),
      );
      const removed = calls.findIndex((c) => c.startsWith('plugin uninstall tenjin@tenjin'));
      expect(installed).toBeGreaterThan(-1);
      expect(removed).toBeGreaterThan(installed);
      expect(existsSync(join(home, '.local', 'bin', 'eververb'))).toBe(true);
      expect(existsSync(join(home, '.local', 'bin', 'tenjin'))).toBe(false);
      expect(existsSync(join(dataDir, 'wallet.json'))).toBe(true);
      expect(existsSync(join(runtime, 'state.json'))).toBe(true);

      // The person's rules name EverVerb's tools now; the denial holds.
      expect(await readFile(join(home, '.claude', 'agents', 'reviewer.md'), 'utf8')).toContain(
        'disallowedTools: mcp__plugin_eververb_router__request',
      );
      expect(JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'))).toEqual({
        permissions: { deny: ['mcp__plugin_eververb_router__request'] },
      });
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, saved);
      if (saved.EVERVERB_E2E_KEEP !== '1') await rm(root, { recursive: true, force: true });
    }
  },
  300_000,
);
