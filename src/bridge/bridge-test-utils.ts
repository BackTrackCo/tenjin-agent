import { createHash } from 'node:crypto';
import { ALPHA32_ATTESTATIONS } from '../lib/fixtures/npm-attestations';
import { StoreExecError, type ExecFn } from '../lib/os-store';

/**
 * AN IN-MEMORY macOS KEYCHAIN AND LINUX KEYRING behind the store-CLI seam, for
 * the move's tests: `security` and `secret-tool` answered from a map keyed by
 * service and account. No real keychain is ever touched.
 */
export interface MemoryStores {
  exec: ExecFn;
  get(service: string, account: string): string | undefined;
  set(service: string, account: string, value: string): void;
  /** The labels `secret-tool store` was given, by service and account. */
  label(service: string, account: string): string | undefined;
  /** Every entry, as `service|account`. */
  keys(): string[];
  /** Answer a read of this account with a locked keychain from now on. */
  lock(service: string, account: string): void;
  /** Make every read of this account answer `value`, whatever was written: a write that does not read back. */
  corrupt(service: string, account: string, value: string): void;
}

export function memoryStores(): MemoryStores {
  const entries = new Map<string, string>();
  const labels = new Map<string, string>();
  const locked = new Set<string>();
  const corrupted = new Map<string, string>();
  const key = (s: string, a: string) => `${s}|${a}`;
  const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1] ?? '';
  const read = (k: string): string | undefined => corrupted.get(k) ?? entries.get(k);

  const exec: ExecFn = async (file, args, stdin) => {
    if (file === 'security') {
      if (args[0] === 'default-keychain') return { stdout: '"login.keychain-db"\n', stderr: '' };
      if (args[0] === 'find-generic-password') {
        const k = key(arg(args, '-s'), arg(args, '-a'));
        if (locked.has(k)) {
          throw new StoreExecError('security', {
            code: 36,
            stderr: 'User interaction is not allowed.',
          });
        }
        const value = read(k);
        if (value === undefined) throw new StoreExecError('security', { code: 44 });
        return { stdout: `${value}\n`, stderr: '' };
      }
      if (args[0] === 'delete-generic-password') {
        const k = key(arg(args, '-s'), arg(args, '-a'));
        if (!entries.delete(k)) throw new StoreExecError('security', { code: 44 });
        corrupted.delete(k);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '-i') {
        const m =
          /^add-generic-password -s (\S+) -a (\S+) (?:-w '([^']*)'|-X ([0-9a-f]+))( -U)?\n$/.exec(
            stdin ?? '',
          );
        if (m === null) throw new StoreExecError('security', { code: 1 });
        const [, service = '', account = '', plain, hex, update] = m;
        const k = key(service, account);
        if (entries.has(k) && update === undefined) {
          throw new StoreExecError('security', { code: 45 });
        }
        entries.set(k, plain ?? Buffer.from(hex ?? '', 'hex').toString('utf8'));
        return { stdout: '', stderr: '' };
      }
    }
    if (file === 'secret-tool') {
      const k = key(arg(args, 'service'), arg(args, 'account'));
      if (args[0] === 'lookup') {
        if (locked.has(k)) throw new StoreExecError('secret-tool', { code: 2, stderr: 'locked' });
        const value = read(k);
        if (value === undefined) throw new StoreExecError('secret-tool', { code: 1, stderr: '' });
        return { stdout: value, stderr: '' };
      }
      if (args[0] === 'store') {
        entries.set(k, stdin ?? '');
        const l = args.find((a) => a.startsWith('--label='));
        if (l !== undefined) labels.set(k, l.slice('--label='.length));
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'clear') {
        entries.delete(k);
        corrupted.delete(k);
        return { stdout: '', stderr: '' };
      }
    }
    throw new StoreExecError(file, { code: 'ENOENT', enoent: true });
  };

  return {
    exec,
    get: (s, a) => entries.get(key(s, a)),
    set: (s, a, v) => void entries.set(key(s, a), v),
    label: (s, a) => labels.get(key(s, a)),
    keys: () => [...entries.keys()].sort(),
    lock: (s, a) => void locked.add(key(s, a)),
    corrupt: (s, a, v) => void corrupted.set(key(s, a), v),
  };
}

/**
 * A FAKE npm REGISTRY for one `eververb` release, behind the fetch seam: its
 * dist-tags, its publish time, its version metadata, npm's attestations and
 * the tarball. The attestations are npm's real answer for tenjin-cli
 * 0.1.0-alpha.32 with the SLSA statement moved to this package, version and
 * sha512, and `workflow` laid over the one it names (EverVerb's release
 * workflow unless a test says otherwise). The real provenance check reads
 * them: nothing here skips it.
 */
export function eververbRegistry(o: {
  version: string;
  tarball: Buffer;
  publishedAt: string;
  workflow?: Record<string, string>;
  /** Answer the attestations with a 404, as for a release that carries none. */
  noAttestations?: boolean;
}): typeof fetch & { urls: string[] } {
  const registry = 'https://registry.npmjs.org';
  const sha512 = createHash('sha512').update(o.tarball);
  const digest = sha512.digest();
  const integrity = `sha512-${digest.toString('base64')}`;
  const tarballUrl = `${registry}/eververb/-/eververb-${o.version}.tgz`;
  const attestations = structuredClone(ALPHA32_ATTESTATIONS);
  const envelope = attestations.attestations.find(
    (a) => a.predicateType === 'https://slsa.dev/provenance/v1',
  )!.bundle.dsseEnvelope;
  const statement = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
  statement.subject = [
    { name: `pkg:npm/eververb@${o.version}`, digest: { sha512: digest.toString('hex') } },
  ];
  Object.assign(statement.predicate.buildDefinition.externalParameters.workflow, {
    repository: 'https://github.com/BackTrackCo/eververb-cli',
    path: '.github/workflows/release.yml',
    ref: 'refs/heads/main',
    ...o.workflow,
  });
  envelope.payload = Buffer.from(JSON.stringify(statement)).toString('base64');
  const routes: Record<string, () => Response> = {
    [`${registry}/-/package/eververb/dist-tags`]: () => Response.json({ latest: o.version }),
    [`${registry}/eververb`]: () =>
      Response.json({
        name: 'eververb',
        'dist-tags': { latest: o.version },
        time: { [o.version]: o.publishedAt },
      }),
    [`${registry}/eververb/${o.version}`]: () =>
      Response.json({
        name: 'eververb',
        version: o.version,
        dist: { tarball: tarballUrl, integrity },
      }),
    ...(o.noAttestations === true
      ? {}
      : {
          [`${registry}/-/npm/v1/attestations/eververb@${o.version}`]: () =>
            Response.json(attestations),
        }),
    [tarballUrl]: () => new Response(new Uint8Array(o.tarball)),
  };
  const urls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    const route = routes[url];
    return route !== undefined ? route() : new Response('missing', { status: 404 });
  }) as typeof fetch & { urls: string[] };
  impl.urls = urls;
  return impl;
}
