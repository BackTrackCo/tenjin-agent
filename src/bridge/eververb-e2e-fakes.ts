import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * STATEFUL FAKE `claude`, `codex`, `security` AND `secret-tool` BINARIES for
 * the move's end-to-end harness (`eververb-move.e2e.test.ts`) and the test of
 * Tenjin's removal, which reads Claude Code's record back. Each is a Node
 * script run by the Node that runs the harness, keeping its state as JSON
 * under `state`: the plugins and marketplaces Claude Code and Codex hold, and
 * a keychain and keyring by service and account. Put `bin` first on PATH and
 * every child the move starts (EverVerb's own install and doctor included)
 * talks to these, never to the real tools.
 */

const CLAUDE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const state = process.env.FAKE_STATE;
const config = process.env.CLAUDE_CONFIG_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'claude.log'), args.join(' ') + '\n');
const plugins = path.join(config, 'plugins');
fs.mkdirSync(plugins, { recursive: true });
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(plugins, f), 'utf8')); } catch { return d; } };
const write = (f, v) => fs.writeFileSync(path.join(plugins, f), JSON.stringify(v, null, 2));
const flag = (n) => { const i = args.indexOf(n); return i === -1 ? undefined : args[i + 1]; };
const scope = flag('--scope') || flag('-s') || 'user';
const out = (v) => process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v)) + '\n');
const installed = read('installed_plugins.json', { version: 2, plugins: {} });
const markets = read('known_marketplaces.json', {});
const cmd = args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ');
// A test names one command that fails, as a plugin Claude Code holds open would.
const failing = process.env.FAKE_CLAUDE_FAIL;
if (failing && cmd.startsWith(failing)) { out({ outcome: 'error', message: failing + ' failed' }); process.exit(1); }
if (args[0] === '--version') out('2.1.296 (Claude Code)');
else if (cmd.startsWith('plugin marketplace list')) out(Object.entries(markets).map(([name, m]) => ({ name, source: 'directory', path: m.installLocation })));
else if (cmd.startsWith('plugin marketplace add')) {
  const dir = path.resolve(args[3]);
  const name = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), 'utf8')).name;
  markets[name] = { source: { source: 'directory', path: dir }, installLocation: dir, lastUpdated: new Date().toISOString() };
  write('known_marketplaces.json', markets);
  out({ command: 'marketplace-add', outcome: 'ok', marketplace: name, message: 'Successfully added marketplace: ' + name });
} else if (cmd.startsWith('plugin marketplace remove')) {
  delete markets[args[3]];
  write('known_marketplaces.json', markets);
  out({ command: 'marketplace-remove', outcome: 'ok', marketplace: args[3] });
} else if (cmd.startsWith('plugin install') || cmd.startsWith('plugin update')) {
  const id = args[2];
  const [name, market] = id.split('@');
  const m = markets[market];
  if (!m) { out({ command: 'install', outcome: 'error', message: 'no marketplace ' + market }); process.exit(1); }
  const entry = { scope, installPath: path.join(m.installLocation, name), version: 'local', installedAt: new Date().toISOString(), ...(scope === 'user' ? {} : { projectPath: process.cwd() }) };
  const list = (installed.plugins[id] || []).filter((e) => e.scope !== scope || (e.projectPath || null) !== (entry.projectPath || null));
  installed.plugins[id] = [...list, entry];
  write('installed_plugins.json', installed);
  out(cmd.startsWith('plugin update') ? { command: 'update', outcome: 'ok', plugin: id, updateOutcome: 'updated' } : { command: 'install', outcome: 'ok', plugin: id, pluginId: id, scope });
} else if (cmd.startsWith('plugin uninstall')) {
  const id = args[2];
  const here = scope === 'user' ? null : process.cwd();
  installed.plugins[id] = (installed.plugins[id] || []).filter((e) => e.scope !== scope || (e.projectPath || null) !== here);
  if (installed.plugins[id].length === 0) delete installed.plugins[id];
  write('installed_plugins.json', installed);
  out({ command: 'uninstall', outcome: 'ok', plugin: id });
} else if (cmd.startsWith('plugin list')) {
  const rows = [];
  for (const [id, entries] of Object.entries(installed.plugins)) for (const e of entries) rows.push({ id, version: e.version, scope: e.scope, enabled: true, ...(e.projectPath ? { projectPath: e.projectPath } : {}) });
  out(rows);
} else if (cmd.startsWith('mcp get')) {
  const ids = Object.keys(installed.plugins);
  const name = args[2] || '';
  const plugin = name.split(':')[1];
  if (ids.some((id) => id.split('@')[0] === plugin)) out(name + ':\n  Scope: Dynamic config\n  Status: ✔ Connected');
  else { process.stderr.write('No MCP server found with name: ' + name + '\n'); process.exit(1); }
} else if (cmd.startsWith('mcp remove')) out('Removed MCP server ' + args[2]);
else { process.stderr.write('fake claude: unknown command ' + args.join(' ') + '\n'); process.exit(1); }
`;

const CODEX = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'codex.log'), args.join(' ') + '\n');
const file = path.join(state, 'codex.json');
const s = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { markets: {}, plugins: [] }; } })();
const save = () => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const out = (v) => process.stdout.write(JSON.stringify(v) + '\n');
const cmd = args.slice(0, 3).join(' ');
if (args[0] === '--version') process.stdout.write('codex-cli 0.130.0\n');
else if (cmd === 'plugin marketplace add') {
  const dir = path.resolve(args[3]);
  const name = JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'plugins', 'marketplace.json'), 'utf8')).name;
  s.markets[name] = dir; save(); out({ name, path: dir });
} else if (cmd === 'plugin marketplace remove') { delete s.markets[args[3]]; save(); out({ removed: args[3] }); }
else if (args[0] === 'plugin' && args[1] === 'add') { s.plugins = [...new Set([...s.plugins, args[2]])]; save(); out({ added: args[2] }); }
else if (args[0] === 'plugin' && args[1] === 'remove') { s.plugins = s.plugins.filter((p) => p !== args[2]); save(); out({ removed: args[2] }); }
else { process.stderr.write('fake codex: unknown command ' + args.join(' ') + '\n'); process.exit(1); }
`;

/** macOS's `security`, for the generic-password commands the CLI sends, over a JSON file. */
const SECURITY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.env.FAKE_STATE, 'keychain.json');
const s = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } })();
const save = () => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const args = process.argv.slice(2);
const flag = (a, n) => a[a.indexOf(n) + 1];
const key = (a) => flag(a, '-s') + '|' + flag(a, '-a');
if (args[0] === 'default-keychain') process.stdout.write('    "/fake/login.keychain-db"\n');
else if (args[0] === 'find-generic-password') {
  const v = s[key(args)];
  if (v === undefined) { process.stderr.write('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n'); process.exit(44); }
  process.stdout.write(v + '\n');
} else if (args[0] === 'delete-generic-password') {
  if (s[key(args)] === undefined) process.exit(44);
  delete s[key(args)]; save();
} else if (args[0] === '-i') {
  const input = fs.readFileSync(0, 'utf8');
  for (const line of input.split('\n').filter(Boolean)) {
    const m = /^add-generic-password -s (\S+) -a (\S+) (?:-w '([^']*)'|-X ([0-9a-f]+))( -U)?$/.exec(line);
    if (!m) process.exit(1);
    const k = m[1] + '|' + m[2];
    if (s[k] !== undefined && !m[5]) process.exit(45);
    s[k] = m[3] !== undefined ? m[3] : Buffer.from(m[4], 'hex').toString('utf8');
  }
  save();
} else process.exit(1);
`;

/** libsecret's `secret-tool`, for lookup, store and clear, over the same file. */
const SECRET_TOOL = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.env.FAKE_STATE, 'keychain.json');
const s = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } })();
const save = () => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const args = process.argv.slice(2);
const attr = (n) => args[args.indexOf(n) + 1];
const k = attr('service') + '|' + attr('account');
if (args[0] === 'lookup') { if (s[k] === undefined) process.exit(1); process.stdout.write(s[k]); }
else if (args[0] === 'store') { s[k] = fs.readFileSync(0, 'utf8'); save(); }
else if (args[0] === 'clear') { delete s[k]; save(); }
else process.exit(1);
`;

export interface E2eFakes {
  bin: string;
  state: string;
  /** Every command line the fake `claude` received. */
  claudeCalls(): Promise<string[]>;
  codexCalls(): Promise<string[]>;
  keychain(): Promise<Record<string, string>>;
  setKeychain(service: string, account: string, value: string): Promise<void>;
}

export async function e2eFakes(root: string, node: string): Promise<E2eFakes> {
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  await mkdir(bin, { recursive: true });
  await mkdir(state, { recursive: true });
  const scripts: Record<string, string> = {
    claude: CLAUDE,
    codex: CODEX,
    security: SECURITY,
    'secret-tool': SECRET_TOOL,
  };
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(join(bin, name), `#!${node}\n${body}`);
    await chmod(join(bin, name), 0o755);
  }
  const lines = async (f: string) =>
    (await readFile(join(state, f), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const keychain = async () =>
    JSON.parse(await readFile(join(state, 'keychain.json'), 'utf8').catch(() => '{}')) as Record<
      string,
      string
    >;
  return {
    bin,
    state,
    claudeCalls: () => lines('claude.log'),
    codexCalls: () => lines('codex.log'),
    keychain,
    async setKeychain(service, account, value) {
      const s = await keychain();
      s[`${service}|${account}`] = value;
      await writeFile(join(state, 'keychain.json'), JSON.stringify(s, null, 2));
    },
  };
}
