// Prints what the published package weighs: the tarball and unpacked size, the
// file count, the files over the Claude Code plugin directory's 256 KiB review
// line, and the JavaScript bytes each bundled package puts in dist. It reads
// `npm pack --dry-run` for the package and the esbuild metafiles in
// .bundle-meta for the per-package split, so it needs a `pnpm build` first.
//
//   pnpm run size            # human-readable report
//   pnpm run size -- --json  # the same numbers as JSON, to diff two builds
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const META_DIR = join(ROOT, '.bundle-meta');
const LIMIT = 256 * 1024;

if (!existsSync(join(ROOT, 'dist', 'index.js')) || !existsSync(META_DIR)) {
  console.error('bundle-size: no build found; run `pnpm build` first.');
  process.exit(1);
}

const packed = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
);
// npm 10 prints an array of packages; npm 11 and later key them by name.
const pack = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
const files = pack.files;
const js = files.filter((f) => /\.m?js$/.test(f.path));
const maps = files.filter((f) => f.path.endsWith('.map'));
const large = files.filter((f) => f.size > LIMIT).sort((a, b) => b.size - a.size);

/** `node_modules/.pnpm/a@1/node_modules/@scope/name/x.js` -> `@scope/name@1.2.3` */
function packageOf(input) {
  const at = input.lastIndexOf('node_modules/');
  if (at === -1) return '(eververb)';
  const [first, second] = input.slice(at + 'node_modules/'.length).split('/');
  const name = first.startsWith('@') ? `${first}/${second}` : first;
  const store = input.match(/node_modules\/\.pnpm\/([^/]+)\//);
  const version = store?.[1].match(/@(\d[^_]*)/)?.[1];
  return version ? `${name}@${version}` : name;
}

const perPackage = new Map();
for (const file of readdirSync(META_DIR).filter((f) => f.endsWith('.json'))) {
  const { outputs } = JSON.parse(readFileSync(join(META_DIR, file), 'utf8'));
  for (const output of Object.values(outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      const name = packageOf(input);
      perPackage.set(name, (perPackage.get(name) ?? 0) + bytesInOutput);
    }
  }
}
const packages = [...perPackage.entries()]
  .filter(([, bytes]) => bytes > 0)
  .sort((a, b) => b[1] - a[1]);

const sum = (list) => list.reduce((n, f) => n + f.size, 0);
const report = {
  tarballBytes: pack.size,
  unpackedBytes: pack.unpackedSize,
  files: files.length,
  jsFiles: js.length,
  jsBytes: sum(js),
  mapFiles: maps.length,
  mapBytes: sum(maps),
  over256KiB: large.map((f) => ({ path: f.path, bytes: f.size })),
  bundledBytesByPackage: Object.fromEntries(packages),
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MiB`;
const kb = (n) => `${(n / 1024).toFixed(0)} KiB`;
const totalBundled = packages.reduce((n, [, bytes]) => n + bytes, 0);
console.log(`tarball         ${mb(report.tarballBytes)}`);
console.log(`unpacked        ${mb(report.unpackedBytes)} in ${report.files} files`);
console.log(`javascript      ${mb(report.jsBytes)} in ${report.jsFiles} files`);
console.log(`source maps     ${mb(report.mapBytes)} in ${report.mapFiles} files`);
console.log(`over 256 KiB    ${large.length} files`);
for (const f of large) console.log(`  ${kb(f.size).padStart(8)}  ${f.path}`);
console.log(`bundled bytes by package (${mb(totalBundled)} in all):`);
for (const [name, bytes] of packages) {
  const share = ((bytes / totalBundled) * 100).toFixed(1);
  console.log(`  ${kb(bytes).padStart(8)}  ${share.padStart(5)}%  ${name}`);
}
