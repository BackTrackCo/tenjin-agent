import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = mkdtempSync(join(tmpdir(), 'eververb-installer-smoke-'));
const windows = process.platform === 'win32';
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const psQuote = (s) => `'${s.replaceAll("'", "''")}'`;
try {
  const home = join(fixture, 'home');
  const bin = join(fixture, 'bin');
  const packageDir = join(fixture, 'package');
  const key = `${windows ? 'win' : process.platform}-${process.arch}`;
  const version = process.versions.node;
  const nodeTop = `node-v${version}-${key}`;
  const nodeDir = join(fixture, 'node-source', nodeTop);
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(join(packageDir, 'dist'), { recursive: true });
  let nodeArchive;
  if (windows) {
    mkdirSync(nodeDir, { recursive: true });
    copyFileSync(process.execPath, join(nodeDir, 'node.exe'));
    nodeArchive = join(fixture, 'node.zip');
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path ${psQuote(nodeDir)} -DestinationPath ${psQuote(nodeArchive)}`,
    ]);
  } else {
    mkdirSync(join(nodeDir, 'bin'), { recursive: true });
    const node = join(nodeDir, 'bin', 'node');
    writeFileSync(node, `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`);
    chmodSync(node, 0o755);
    nodeArchive = join(fixture, 'node.tar.gz');
    execFileSync('tar', ['-czf', nodeArchive, '-C', join(fixture, 'node-source'), nodeTop]);
  }
  const hash = createHash('sha256').update(readFileSync(nodeArchive)).digest('hex');
  const sha256 = Object.fromEntries(
    ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win-arm64', 'win-x64'].map((k) => [
      k,
      hash,
    ]),
  );
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: 'eververb',
      version: '0.0.0-alpha.1',
      type: 'module',
      eververbRuntime: { node: { version, sha256 } },
    }),
  );
  writeFileSync(
    join(packageDir, 'dist', 'index.js'),
    `import {writeFileSync} from 'node:fs'; if (process.env.EVERVERB_SMOKE_EXIT) process.exit(Number(process.env.EVERVERB_SMOKE_EXIT)); writeFileSync(process.env.EVERVERB_SMOKE_RECEIPT, JSON.stringify({args:process.argv.slice(2), archive:process.env.EVERVERB_BOOTSTRAP_NODE_ARCHIVE, proxy:process.env.HTTPS_PROXY, stdinTTY:process.stdin.isTTY === true, stdoutTTY:process.stdout.isTTY === true}));\n`,
  );
  const cliArchive = join(fixture, 'cli.tgz');
  execFileSync('tar', ['-czf', cliArchive, '-C', fixture, 'package']);
  const output = join(fixture, 'artifacts');
  execFileSync(process.execPath, [
    join(root, 'scripts', 'build-installers.mjs'),
    cliArchive,
    output,
  ]);
  const receipt = join(fixture, 'receipt.json');
  const scopeReceipt = join(fixture, 'scope.json');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    EVERVERB_DATA_DIR: '',
    EVERVERB_SMOKE_RECEIPT: receipt,
    EVERVERB_SMOKE_SCOPE_RECEIPT: scopeReceipt,
    EVERVERB_SMOKE_NODE: nodeArchive,
    EVERVERB_SMOKE_CLI: cliArchive,
    EVERVERB_SMOKE_INSTALLER: join(output, 'install.sh'),
    HTTPS_PROXY: 'http://fixture.invalid:8080',
  };
  // Node inherits the runner's PowerShell 7 module path; the child tests Windows PowerShell 5.1.
  if (windows)
    env.PSModulePath = join(
      env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'Modules',
    );
  let command;
  let args;
  if (windows) {
    const wrapper = join(fixture, 'run.ps1');
    writeFileSync(
      wrapper,
      `class FixtureClient {\n [object]$Proxy\n [void] DownloadFile([string]$url, [string]$path) {\n  $source = if ($url.Contains('nodejs.org')) { $env:EVERVERB_SMOKE_NODE } else { $env:EVERVERB_SMOKE_CLI }\n  Copy-Item -LiteralPath $source -Destination $path\n  if ($env:EVERVERB_SMOKE_CORRUPT -and $url.Contains($env:EVERVERB_SMOKE_CORRUPT)) { Add-Content -LiteralPath $path -Value 'corrupt' }\n }\n [void] Dispose() {}\n}\nfunction New-Object { param($TypeName, $ArgumentList) if ($TypeName -eq 'Net.WebClient') { return [FixtureClient]::new() }; return Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList }\n$ErrorActionPreference = 'Continue'\n$Failed = $false\ntry { if ($env:EVERVERB_SMOKE_DIRECT) { & ${psQuote(join(output, 'install.ps1'))} --yes --harness codex } else { Invoke-Expression (Get-Content -LiteralPath ${psQuote(join(output, 'install.ps1'))} -Raw) } } catch { $Failed = $true; Write-Host $_ }\nif ($ErrorActionPreference -ne 'Continue') { throw 'Installer changed the caller ErrorActionPreference' }\n[IO.File]::WriteAllText($env:EVERVERB_SMOKE_SCOPE_RECEIPT, (@{ failed = $Failed; returnedToCaller = $true } | ConvertTo-Json))\nif ($Failed) { exit 1 }\n`,
    );
    command = 'powershell';
    args = ['-NoProfile', '-File', wrapper];
  } else {
    for (const name of ['node', 'npm']) {
      const unavailable = join(bin, name);
      writeFileSync(unavailable, '#!/bin/sh\necho System Node/npm must not be used >&2\nexit 1\n');
      chmodSync(unavailable, 0o755);
    }
    for (const [name, variable] of [
      ['uname', 'EVERVERB_SMOKE_OS'],
      ['getconf', 'EVERVERB_SMOKE_LIBC'],
      ['sw_vers', 'EVERVERB_SMOKE_MACOS'],
    ]) {
      const command = join(bin, name);
      writeFileSync(
        command,
        `#!/bin/sh\nif [ -n "$${variable}" ]; then printf '%s\\n' "$${variable}"; else exec /usr/bin/${name} "$@"; fi\n`,
      );
      chmodSync(command, 0o755);
    }
    const curl = join(bin, 'curl');
    writeFileSync(
      curl,
      `#!/bin/sh\nif [ -n "$EVERVERB_SMOKE_INTERRUPT" ]; then exit 56; fi\nfor arg do case "$arg" in https://*) url=$arg ;; esac; done\ncase "$url" in https://eververb.com/install.sh) cat "$EVERVERB_SMOKE_INSTALLER"; exit ;; esac\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then shift; dest=$1; fi; shift; done\ncase "$url" in *nodejs.org*) src=$EVERVERB_SMOKE_NODE ;; *) src=$EVERVERB_SMOKE_CLI ;; esac\ncp "$src" "$dest"\ncase "$url" in *"$EVERVERB_SMOKE_CORRUPT"*) if [ -n "$EVERVERB_SMOKE_CORRUPT" ]; then printf corrupt >> "$dest"; fi ;; esac\n`,
    );
    chmodSync(curl, 0o755);
    env.PATH = `${bin}:${process.env.PATH}`;
    command = 'sh';
    args = [join(output, 'install.sh'), '--yes', '--harness', 'codex'];
  }
  const run = (extra = {}) => {
    rmSync(scopeReceipt, { force: true });
    const result = spawnSync(command, args, {
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 60000,
    });
    if (windows) {
      if (!existsSync(scopeReceipt))
        throw new Error(`PowerShell installer did not return to its caller: ${result.stderr}`);
      const scope = JSON.parse(readFileSync(scopeReceipt, 'utf8'));
      if (!scope.returnedToCaller || scope.failed !== (result.status !== 0))
        throw new Error('PowerShell installer lost its success/failure status');
    }
    return result;
  };
  const success = run();
  if (success.status !== 0)
    throw new Error(`Native installer failed: ${success.stderr || success.stdout}`);
  const result = JSON.parse(readFileSync(receipt, 'utf8'));
  if (
    JSON.stringify(result.args) !==
    JSON.stringify(windows ? ['install'] : ['install', '--yes', '--harness', 'codex'])
  )
    throw new Error(`Installer lost arguments: ${JSON.stringify(result.args)}`);
  if (result.proxy !== env.HTTPS_PROXY || !result.archive)
    throw new Error('Bootstrap lost proxy or archive handoff');
  if (existsSync(result.archive)) throw new Error('Installer left temporary archive behind');
  rmSync(receipt);
  if (windows) {
    const direct = run({ EVERVERB_SMOKE_DIRECT: '1' });
    if (direct.status !== 0)
      throw new Error(`Direct PowerShell installer failed: ${direct.stderr || direct.stdout}`);
    const directReceipt = JSON.parse(readFileSync(receipt, 'utf8'));
    if (
      JSON.stringify(directReceipt.args) !==
      JSON.stringify(['install', '--yes', '--harness', 'codex'])
    )
      throw new Error(
        `Direct PowerShell installer lost arguments: ${JSON.stringify(directReceipt.args)}`,
      );
    rmSync(receipt);
  }
  const cliFailed = run({ EVERVERB_SMOKE_EXIT: '7' });
  if (cliFailed.status === 0 || existsSync(receipt))
    throw new Error('Installer hid a failed CLI setup');
  for (const target of ['nodejs.org', 'registry.npmjs.org']) {
    const failed = run({ EVERVERB_SMOKE_CORRUPT: target });
    if (failed.status === 0 || existsSync(receipt))
      throw new Error(`Corrupt ${target} reached CLI`);
  }
  if (!windows) {
    // A real shell pipeline leaves the installer's stdin attached to curl.
    // script gives it a controlling terminal just as a person's shell does;
    // its BSD and GNU command-line forms differ.
    const pipeline = (tty, installArgs = [], extra = {}) => {
      rmSync(receipt, { force: true });
      const line = `curl -fsSL https://eververb.com/install.sh | sh -s -- ${installArgs.map(quote).join(' ')}`;
      return spawnSync(
        tty ? 'script' : 'sh',
        tty
          ? process.platform === 'darwin'
            ? ['-q', '/dev/null', 'sh', '-c', line]
            : ['-q', '-e', '-c', line, '/dev/null']
          : ['-c', line],
        {
          env: { ...env, ...extra },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 60000,
        },
      );
    };
    for (const [tty, installArgs] of [
      [false, []],
      [true, []],
      [true, ['--yes', '--harness', 'codex']],
      [true, ['--json']],
    ]) {
      const piped = pipeline(tty, installArgs);
      if (piped.status !== 0)
        throw new Error(`Piped installer failed: ${piped.error ?? piped.stderr + piped.stdout}`);
      const result = JSON.parse(readFileSync(receipt, 'utf8'));
      if (result.stdinTTY !== tty || result.stdoutTTY !== tty)
        throw new Error(`Piped installer lost terminal input: ${JSON.stringify(result)}`);
      if (JSON.stringify(result.args) !== JSON.stringify(['install', ...installArgs]))
        throw new Error(`Piped installer lost arguments: ${JSON.stringify(result.args)}`);
      if (existsSync(result.archive)) throw new Error('Piped installer left its archive behind');
      console.log(
        `installer-smoke: curl | sh ${tty ? 'terminal' : 'headless'} ${installArgs.join(' ')}: stdinTTY=${result.stdinTTY}, stdoutTTY=${result.stdoutTTY}`,
      );
    }
    for (const tty of [false, true]) {
      const failed = pipeline(tty, [], { EVERVERB_SMOKE_EXIT: '7' });
      if (failed.status !== 7 || existsSync(receipt))
        throw new Error(`Piped installer lost CLI failure status: ${failed.status}`);
    }
    const corrupt = pipeline(true, [], { EVERVERB_SMOKE_CORRUPT: 'nodejs.org' });
    if (corrupt.status === 0 || existsSync(receipt))
      throw new Error('Piped installer let a corrupt Node download reach the CLI');
    for (const libc of ['musl', 'glibc 2.17']) {
      const failed = run({ EVERVERB_SMOKE_OS: 'Linux', EVERVERB_SMOKE_LIBC: libc });
      if (failed.status === 0 || existsSync(receipt))
        throw new Error(`Unsupported ${libc} reached CLI`);
    }
    for (const [macos, refused] of [
      ['13.4.1', true],
      ['12', true],
      ['13.5', false],
      ['14', false],
    ]) {
      // The uname stub answers `-m` too, so an accepted version still stops, at the architecture.
      const darwin = run({ EVERVERB_SMOKE_OS: 'Darwin', EVERVERB_SMOKE_MACOS: macos });
      if (darwin.status === 0 || existsSync(receipt))
        throw new Error(`Stubbed macOS ${macos} reached CLI`);
      if (darwin.stderr.includes('macOS 13.5 or newer') !== refused)
        throw new Error(`macOS ${macos} was ${refused ? 'not ' : ''}refused by version`);
    }
    const interrupted = run({ EVERVERB_SMOKE_INTERRUPT: '1' });
    if (interrupted.status === 0 || existsSync(receipt))
      throw new Error('Interrupted download reached CLI');
  }
  const custom = run({ EVERVERB_DATA_DIR: join(fixture, 'custom') });
  if (custom.status === 0 || existsSync(receipt) || existsSync(join(fixture, 'custom')))
    throw new Error('Custom data directory was not refused before mutation');
  console.log(
    `installer-smoke: ${key} passed: native execution, arguments, proxy, cleanup, both integrity failures, custom-profile refusal`,
  );
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
