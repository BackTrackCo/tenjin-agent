#!/usr/bin/env node
// Bin entry. The Node version guard runs BEFORE importing anything else — no
// static imports above it — so an out-of-support runtime gets one JSON error
// envelope plus a human stderr line instead of a syntax/parse crash from a
// lazily-loaded module written in newer syntax. Kept in conservative syntax.
const MIN_NODE_MAJOR = 22;

const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);

if (Number.isNaN(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
  const envelope = {
    schemaVersion: 1,
    command: 'preflight',
    ok: false,
    error: {
      code: 'NODE_UNSUPPORTED',
      message: `EverVerb CLI requires Node ${MIN_NODE_MAJOR} or newer (found ${process.versions.node}).`,
      fix: `Install Node ${MIN_NODE_MAJOR} or newer`,
    },
  };
  process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
  process.stderr.write(`error: Node ${MIN_NODE_MAJOR}+ required, found ${process.versions.node}\n`);
  process.exit(1);
}

// A STALE COPY HANDS OFF TO EVERVERB'S RUNTIME. npm's global bin folder can come
// before `~/.local/bin` on PATH, so an `eververb` typed in a terminal may be an
// npm copy older than the runtime the plugin runs; it must not answer for it.
// When the runtime's current version is strictly newer, this build runs that
// one instead, `install` included, so an old copy never sets up anything older
// than what is already running. The status line, the hooks and `eververb mcp` pay
// nothing for this check; any failure falls through and this build runs.
const verb = process.argv[2];
if (
  verb !== 'status-line' &&
  verb !== 'hook' &&
  verb !== 'mcp' &&
  process.env.EVERVERB_HANDOFF !== '1'
) {
  const [{ handoffTarget }, { default: pkg }] = await Promise.all([
    import('./lib/runtime-layout'),
    import('../package.json'),
  ]);
  const target = handoffTarget(import.meta.url, pkg.version, process.env);
  if (target !== null) {
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(target.node, [target.entry, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, EVERVERB_HANDOFF: '1' },
    });
    if (run.error === undefined) process.exit(run.status ?? 1);
  }
}

// THE STATUS LINE NEVER LOADS THE CLI. Claude Code runs it once a second for as
// long as a session is open, and commander, zod and the command tree are parse
// cost it has no use for. Only the bare invocation is diverted; `--help` and
// every flag fall through to the command tree, which registers it like any verb.
if (process.argv.length === 3 && process.argv[2] === 'status-line') {
  const { statusLineMain } = await import('./router/status-line');
  await statusLineMain();
  process.exit(0);
}

// THE PLUGIN'S SessionStart LEG NEVER LOADS THE CLI EITHER. It runs before
// every session starts, writes two small files, prints one JSON line when the
// wallet file or its saved passphrase file is unusable, and otherwise reads the
// balance at most once a day, bounded at 2 s, to say when it is low; so it
// takes the same shortcut, and sets up the env proxy itself, for that read
// only. A flag falls through to the command tree. Once its answer
// is out, it starts the daily background update, detached (lib/auto-update):
// after the answer, so the session waits on nothing new, and in a `finally`,
// so a leg that throws, or a module that will not load, still starts the
// update that may replace the build at fault. Starting it never throws and
// never waits.
if (process.argv.length === 4 && process.argv[2] === 'hook' && process.argv[3] === 'alive') {
  const { dataDir } = await import('./lib/paths');
  const dir = dataDir(process.env);
  try {
    const [{ aliveMain }, { default: pkg }] = await Promise.all([
      import('./router/alive'),
      import('../package.json'),
    ]);
    await aliveMain({ dataDir: dir, version: pkg.version });
  } finally {
    (await import('./lib/auto-update')).maybeAutoUpdate({ dataDir: dir, env: process.env });
  }
  process.exit(0);
}

// Stdio's errors are taken before the command writes anything, so a reader
// that already went away (EPIPE) never turns its exit code into a crash, and
// a write error Node reports any other way (a full disk) exits nonzero, said
// on stderr. Output queued on a pipe drains before the exit, since an exit
// before stdout drains cuts a large body off (lib/flush-stdio). A short write
// Node reports as a success is not seen here.
const { exitAfter } = await import('./lib/flush-stdio');
await exitAfter(async () => {
  // After the status line, which sends no request, and the alive leg, which
  // sets it up for its one read: every other process from this bin (the CLI,
  // the other hooks, `eververb mcp`) honours HTTPS_PROXY and NO_PROXY.
  const { useEnvProxy } = await import('./lib/env-proxy');
  useEnvProxy(process.env);

  const { main } = await import('./cli');
  // Here and not in `main`, so an in-process test of the command tree sends no
  // telemetry and mints no install id; see lib/install-identity.
  const { enableCliIdentity } = await import('./lib/install-identity');
  const { dataDir } = await import('./lib/paths');
  enableCliIdentity(dataDir(process.env));
  return main(process.argv.slice(2));
});

// Marks this file a module so top-level await is legal; emits nothing.
export {};
