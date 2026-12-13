import { existsSync } from 'node:fs';
import { cp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnCapture, type UpdateSpawn } from '../commands/update';
import type { CommandContext } from '../context';
import { launcherDir, runtimeDir } from '../lib/paths';
import { nodeBinPath, readRuntimeState, versionEntry } from '../lib/runtime-layout';
import {
  completeValid,
  ensureNode,
  placeVersion,
  readNodePin,
  stageTarball,
} from '../lib/runtime-place';
import type { ReleaseSource } from '../lib/runtime-provenance';
import { fetchDistTags } from '../lib/update-check';
import { commandOnPath, eververbCoversClaude } from './eververb-moved';

/**
 * THE MOVE TO EVERVERB, PART TWO: EverVerb installed as its own runtime, then
 * set up by its own install for the hosts and scopes Tenjin had, and checked
 * by its own doctor. Tenjin's own runtime code places it, with EverVerb's
 * package name, Node pin field and release workflow: the same provenance,
 * integrity and package checks, and nothing that skips them.
 * Bridge code: "Rename the CLI to EverVerb" deletes it.
 */

export const EVERVERB_RELEASE: ReleaseSource = {
  name: 'eververb',
  runtimeField: 'eververbRuntime',
  workflow: {
    repository: 'https://github.com/BackTrackCo/eververb-cli',
    path: '.github/workflows/release.yml',
    ref: 'refs/heads/main',
  },
  owner: 'EverVerb',
};

/** EverVerb's data folder, which only it reads: `~/.eververb`. */
export function eververbDir(home: string): string {
  return join(home, '.eververb');
}

const STAGE_TIMEOUT_MS = 120_000;
const NODE_TIMEOUT_MS = 300_000;
/** One install child: a plugin install and its runtime activation. */
const INSTALL_TIMEOUT_MS = 120_000;
const DOCTOR_TIMEOUT_MS = 60_000;
const TAIL = 600;

/** A runtime build to run: its Node and its entry script. */
export interface Launch {
  node: string;
  /** The script `node` runs; empty when `node` is the program itself (`eververb` on PATH). */
  entry: string;
  version: string;
}

/** Where Tenjin is set up: what EverVerb is set up for in its place. */
export interface Scopes {
  claudeUser: boolean;
  projects: string[];
  codex: boolean;
}

export const noScopes = (s: Scopes): boolean =>
  !s.claudeUser && !s.codex && s.projects.length === 0;

export interface StageDeps {
  fetchImpl?: typeof fetch;
  /** Read `latest` from npm; a test names the version. */
  latest?: () => Promise<string>;
}

/** EverVerb's `latest` on npm. */
export async function eververbLatest(deps: StageDeps, timeoutMs: number): Promise<string> {
  if (deps.latest) return deps.latest();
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
 * EverVerb `version`, placed under `root` (`~/.eververb/runtime`): its
 * tarball checked against npm's provenance from EverVerb's release workflow
 * and its sha512, its Node pinned by its own `eververbRuntime`. When that pin
 * is the Node Tenjin's runtime already holds, the checked copy is reused
 * rather than downloaded again.
 */
export async function stageEververb(
  root: string,
  tenjinRoot: string,
  version: string,
  deps: StageDeps,
): Promise<Launch> {
  const fetchImpl = deps.fetchImpl;
  const stage = await stageTarball(root, version, {
    timeoutMs: STAGE_TIMEOUT_MS,
    release: EVERVERB_RELEASE,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  const pin = readNodePin(stage, EVERVERB_RELEASE.runtimeField);
  if (pin === null) {
    await rm(stage, { recursive: true, force: true });
    throw new Error(`eververb ${version} carries no Node pin`);
  }
  const ours = join(tenjinRoot, 'node', pin.version);
  const theirs = join(root, 'node', pin.version);
  if (completeValid(ours) && !existsSync(theirs)) {
    // `ensureNode` keeps a copy only once its binary says it is that version.
    await cp(ours, theirs, { recursive: true, filter: (src) => !src.endsWith('.complete') });
  }
  const node = await ensureNode(root, pin, {
    timeoutMs: NODE_TIMEOUT_MS,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  await placeVersion(root, stage, version);
  return { node, entry: versionEntry(root, version), version };
}

/** Tenjin's own runtime build, kept through the move, to set Tenjin up again from. */
export function tenjinLaunch(dataDir: string): Launch | null {
  const root = runtimeDir(dataDir);
  const state = readRuntimeState(root);
  if (state === null) return null;
  return {
    node: nodeBinPath(root, state.current.node),
    entry: versionEntry(root, state.current.cli),
    version: state.current.cli,
  };
}

export interface ChildDeps {
  spawn?: UpdateSpawn;
}

/** One child run of a runtime build; throws with the tail of its output when it fails. */
async function run(
  launch: Launch,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  deps: ChildDeps,
): Promise<void> {
  let tail = '';
  const outcome = await (deps.spawn ?? spawnCapture)(
    launch.node,
    launch.entry === '' ? args : [launch.entry, ...args],
    { cwd, timeoutMs, env },
    (chunk) => {
      tail = (tail + chunk).slice(-TAIL);
    },
  );
  if (outcome.kind === 'exit' && outcome.code === 0) return;
  const how =
    outcome.kind === 'exit'
      ? `exited ${outcome.code}`
      : outcome.kind === 'timeout'
        ? 'timed out'
        : 'could not start';
  throw new Error(`\`${args.slice(0, 3).join(' ')}\` ${how}: ${tail.replace(/\s+/g, ' ').trim()}`);
}

/** EverVerb's children never update or move anything themselves. */
const EVERVERB_ENV = { EVERVERB_NO_UPDATE_CHECK: '1' };
/** Tenjin's children never start the move again. */
const TENJIN_ENV = { TENJIN_NO_UPDATE_CHECK: '1' };

/** One install per scope, as `args` names it, at its own folder. */
function installs(s: Scopes, home: string, wallet: boolean): { args: string[]; cwd: string }[] {
  const base = ['install', '--yes', ...(wallet ? [] : ['--no-wallet'])];
  return [
    ...(s.claudeUser ? [{ args: [...base, '--harness', 'claude'], cwd: home }] : []),
    ...s.projects.map((cwd) => ({ args: [...base, '--harness', 'claude', '--project'], cwd })),
    ...(s.codex ? [{ args: [...base, '--harness', 'codex'], cwd: home }] : []),
  ];
}

/** `eververb install`, with no questions, for every scope Tenjin had. */
export async function installEververb(
  launch: Launch,
  scopes: Scopes,
  home: string,
  wallet: boolean,
  deps: ChildDeps,
): Promise<void> {
  for (const { args, cwd } of installs(scopes, home, wallet)) {
    await run(launch, args, cwd, EVERVERB_ENV, INSTALL_TIMEOUT_MS, deps);
  }
}

/** `eververb doctor` passes for every scope: its exit code says so. */
export async function doctorEververb(
  launch: Launch,
  scopes: Scopes,
  home: string,
  deps: ChildDeps,
): Promise<void> {
  const runs = [
    ...(scopes.claudeUser
      ? [{ args: ['doctor', '--json', '--harness', 'claude'], cwd: home }]
      : []),
    ...scopes.projects.map((cwd) => ({ args: ['doctor', '--json', '--harness', 'claude'], cwd })),
    ...(scopes.codex ? [{ args: ['doctor', '--json', '--harness', 'codex'], cwd: home }] : []),
  ];
  for (const { args, cwd } of runs) {
    await run(launch, args, cwd, EVERVERB_ENV, DOCTOR_TIMEOUT_MS, deps);
  }
}

/**
 * The `eververb` an npm install put on PATH, as something to run: the shim
 * itself on POSIX (npm links it to a script with a node shebang); on Windows,
 * where a `.cmd` needs a shell, the script beside it, run by this Node.
 */
export function eververbOnPath(env: NodeJS.ProcessEnv): Launch | null {
  const bin = commandOnPath('eververb', env);
  if (bin === null) return null;
  if (process.platform !== 'win32') return { node: bin, entry: '', version: 'path' };
  const script = join(dirname(bin), 'node_modules', 'eververb', 'dist', 'index.js');
  return existsSync(script) ? { node: process.execPath, entry: script, version: 'path' } : null;
}

/**
 * Whether the person has set EverVerb up in Tenjin's place, after an npm
 * install's move: `eververb` on PATH, Claude Code recording its plugin
 * wherever it records Tenjin's, and its doctor passing for every scope
 * (which checks its Codex plugin too). Null when it has; else why not.
 */
export async function eververbReady(
  scopes: Scopes,
  home: string,
  env: NodeJS.ProcessEnv,
  deps: ChildDeps,
): Promise<string | null> {
  const launch = eververbOnPath(env);
  if (launch === null) return '`eververb` is not on PATH yet';
  if (!eververbCoversClaude(env, home)) {
    return "Claude Code does not record EverVerb's plugin everywhere it records Tenjin's yet";
  }
  try {
    await doctorEververb(launch, scopes, home, deps);
    return null;
  } catch (err) {
    return `EverVerb's doctor does not pass yet: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Undo: `eververb uninstall` for every scope this move set up. Every run is tried. */
export async function uninstallEververb(
  launch: Launch,
  scopes: Scopes,
  home: string,
  deps: ChildDeps,
): Promise<string[]> {
  const problems: string[] = [];
  const runs = [
    ...(scopes.claudeUser || scopes.projects.length > 0
      ? [{ args: ['uninstall', '--all', '--harness', 'claude'], cwd: home }]
      : []),
    ...(scopes.codex ? [{ args: ['uninstall', '--harness', 'codex'], cwd: home }] : []),
  ];
  for (const { args, cwd } of runs) {
    await run(launch, args, cwd, EVERVERB_ENV, INSTALL_TIMEOUT_MS, deps).catch((err: unknown) =>
      problems.push(err instanceof Error ? err.message : String(err)),
    );
  }
  return problems;
}

/** Undo: Tenjin set up again, from its kept runtime, for every scope the move removed. */
export async function restoreTenjin(
  launch: Launch,
  scopes: Scopes,
  home: string,
  wallet: boolean,
  deps: ChildDeps,
): Promise<string[]> {
  const problems: string[] = [];
  for (const { args, cwd } of installs(scopes, home, wallet)) {
    await run(launch, args, cwd, TENJIN_ENV, INSTALL_TIMEOUT_MS, deps).catch((err: unknown) =>
      problems.push(err instanceof Error ? err.message : String(err)),
    );
  }
  return problems;
}

/**
 * Undo: EverVerb's launchers, when its uninstall left them. Only a file that
 * starts `<everDir>/runtime` is removed: once that folder is gone, it starts
 * nothing.
 */
export async function removeEververbLaunchers(
  home: string,
  everDir: string = eververbDir(home),
): Promise<void> {
  const target = join(everDir, 'runtime');
  for (const name of ['eververb', 'eververb.cmd']) {
    const path = join(launcherDir(home), name);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text?.includes(target)) await rm(path, { force: true });
  }
}

/** Tenjin's scopes, from the same records `tenjin uninstall --all` reads. */
export async function tenjinScopes(
  ctx: CommandContext,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<Scopes> {
  const [{ recordedHosts }, { installRecords }] = await Promise.all([
    import('../router/hosts'),
    import('../router/uninstall'),
  ]);
  const hosts = await recordedHosts({}, ctx.dataDir);
  const records = hosts.includes('claude') ? await installRecords(ctx.dataDir, env, home) : [];
  return {
    claudeUser: records.some((r) => r.projectPath === null),
    projects: records.flatMap((r) => (r.projectPath === null ? [] : [r.projectPath])).sort(),
    codex: hosts.includes('codex'),
  };
}
