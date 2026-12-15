import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnCapture, type UpdateSpawn } from '../commands/update';
import { stageTarball } from '../lib/runtime-place';
import type { ReleaseSource } from '../lib/runtime-provenance';
import { fetchDistTags } from '../lib/update-check';
import { sentence } from './eververb-moved';

/**
 * THE MOVE TO EVERVERB, ITS ONE ACTION: `eververb` from npm, checked against
 * its release provenance, then `eververb install`, which does the swap itself.
 * Tenjin's own runtime code stages it, with EverVerb's package name and
 * release workflow: the same provenance, integrity and package checks, and
 * nothing that skips them.
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

export const EVERVERB_RELEASE: ReleaseSource = {
  name: 'eververb',
  workflow: {
    repositories: ['https://github.com/BackTrackCo/eververb-cli'],
    path: '.github/workflows/release.yml',
    ref: 'refs/heads/main',
  },
  owner: 'EverVerb',
};

const STAGE_TIMEOUT_MS = 120_000;
/**
 * `eververb install`: its runtime and Node, then EverVerb set up for every
 * agent and project Tenjin had, and Tenjin removed.
 */
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const TAIL = 600;
/** Its JSON result is one small object; more than this is not one. */
const STDOUT_LIMIT = 64 * 1024;

/** An `eververb` to run: the Node that runs it and its entry script. */
export interface Launch {
  node: string;
  entry: string;
  version: string;
}

/** EverVerb's `latest` on npm. */
export async function eververbLatest(
  timeoutMs: number,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const tags = await fetchDistTags({
    name: EVERVERB_RELEASE.name,
    timeoutMs,
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const latest = tags?.latest;
  if (latest === undefined) throw new Error('npm names no latest version of eververb');
  return latest;
}

/**
 * EverVerb `version`, unpacked under `root` from a tarball that npm's
 * provenance shows EverVerb's release workflow built, with that sha512.
 * Nothing is downloaded before that check passes. It runs on this Node:
 * `eververb install` sets up EverVerb's own runtime and pinned Node.
 */
export async function stageEververb(
  root: string,
  version: string,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<Launch> {
  await rm(root, { recursive: true, force: true });
  const stage = await stageTarball(root, version, {
    timeoutMs: STAGE_TIMEOUT_MS,
    release: EVERVERB_RELEASE,
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  });
  return { node: process.execPath, entry: join(stage, 'dist', 'index.js'), version };
}

/**
 * What a failed `eververb install` says in its JSON result (with no terminal,
 * it prints one): its error's message and fix. Null when stdout is not that.
 */
function failureOf(stdout: string): string | null {
  try {
    const { error } = JSON.parse(stdout) as { error?: { message?: unknown; fix?: unknown } };
    if (typeof error?.message !== 'string') return null;
    return typeof error.fix === 'string'
      ? `${sentence(error.message)} ${error.fix}`
      : error.message;
  } catch {
    return null;
  }
}

/**
 * `eververb install`, with no arguments and no terminal: it swaps every Tenjin
 * setup on the machine for EverVerb's and exits 0 only once EverVerb is set up
 * and Tenjin's plugin is gone. Otherwise throws with its JSON result's message
 * and fix, or, when it printed no such result, the tail of its output.
 */
export async function installEververb(
  launch: Launch,
  home: string,
  deps: { spawn?: UpdateSpawn } = {},
): Promise<void> {
  let tail = '';
  let stdout = '';
  const outcome = await (deps.spawn ?? spawnCapture)(
    launch.node,
    [launch.entry, 'install'],
    { cwd: home, timeoutMs: INSTALL_TIMEOUT_MS },
    (chunk, stream) => {
      tail = (tail + chunk).slice(-TAIL);
      if (stream === 'stdout' && stdout.length < STDOUT_LIMIT) stdout += chunk;
    },
  );
  if (outcome.kind === 'exit' && outcome.code === 0) return;
  const failure = failureOf(stdout);
  if (failure !== null) throw new Error(`\`eververb install\` failed: ${failure}`);
  const how =
    outcome.kind === 'exit'
      ? `exited ${outcome.code}`
      : outcome.kind === 'timeout'
        ? 'timed out'
        : 'could not start';
  throw new Error(`\`eververb install\` ${how}: ${tail.replace(/\s+/g, ' ').trim()}`);
}
