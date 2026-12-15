import { CliError } from './errors';

const REGISTRY = 'https://registry.npmjs.org';
const REGISTRY_FIX = 'Check access to registry.npmjs.org and run `tenjin update` again.';

/**
 * Was this release built by Tenjin's release workflow? `dist.integrity` alone
 * cannot say: the publisher writes it, so whoever holds npm credentials (a
 * phished maintainer, a leftover token) names both the tarball and its hash,
 * and every self-updating runtime would run their release within a day. So a
 * release must also carry npm's SLSA provenance, whose signed statement names
 * `pkg:npm/tenjin-cli@<version>` with that same sha512, built by exactly
 * {@link RELEASE_WORKFLOW}.
 *
 * This trusts npm, which verifies the Sigstore bundle and the workflow's
 * GitHub Actions OIDC identity at publish, so npm credentials alone cannot
 * forge the statement. Full client-side Sigstore verification needs
 * dependencies this package does not carry.
 *
 * It does not stop a compromised release workflow (a malicious commit on
 * `main`, a hijacked run). The background update's day of waiting
 * (`BACKGROUND_COOLDOWN_MS` in commands/update) is the window to move `latest`
 * back before any runtime takes it.
 *
 * Nothing skips this, no env var and no flag, because a bypass is exactly what
 * an attacker would set.
 */
const RELEASE_WORKFLOW = {
  /**
   * This repository, under either of its names: it is renamed to
   * `eververb-cli` on EverVerb's release day, and a tenjin-cli release built
   * after that names the new URL. Accepting both lets a fix to the move to
   * EverVerb (`src/bridge`) still reach a machine on this release. Same org,
   * same workflow file, same branch; no other repository.
   */
  repositories: [
    'https://github.com/BackTrackCo/tenjin-agent',
    'https://github.com/BackTrackCo/eververb-cli',
  ],
  path: '.github/workflows/release.yml',
  ref: 'refs/heads/main',
} as const;

/**
 * ONE PACKAGE THE RUNTIME MAY INSTALL: its npm name, the workflow that may
 * build it, and the name the messages give it. Tenjin's own is the default
 * everywhere; only the move to EverVerb (`src/bridge`) names another, and it
 * gets the same checks.
 */
export interface ReleaseSource {
  name: string;
  workflow: {
    readonly repositories: readonly string[];
    readonly path: string;
    readonly ref: string;
  };
  owner: string;
}
export const TENJIN_RELEASE: ReleaseSource = {
  name: 'tenjin-cli',
  workflow: RELEASE_WORKFLOW,
  owner: 'Tenjin',
};
const SLSA_PROVENANCE = 'https://slsa.dev/provenance/v1';
const ATTESTATIONS = 'https://registry.npmjs.org/-/npm/v1/attestations';

/**
 * Is `workflow` one of `expected`'s repositories with exactly its path and ref
 * ({@link RELEASE_WORKFLOW} for Tenjin), no key more or less?
 */
function isReleaseWorkflow(workflow: unknown, expected: ReleaseSource['workflow']): boolean {
  if (typeof workflow !== 'object' || workflow === null || Array.isArray(workflow)) return false;
  const named = workflow as Record<string, unknown>;
  return (
    Object.keys(named).length === 3 &&
    typeof named.repository === 'string' &&
    expected.repositories.includes(named.repository) &&
    named.path === expected.path &&
    named.ref === expected.ref
  );
}

/**
 * Why the registry's attestations for `<release.name>@<version>` (tenjin-cli
 * unless the move to EverVerb names its own) do not show that `version`, with
 * the sha512 `sha512Hex`, was built by that release's workflow, or null when
 * they do. Null `attestations` is the registry's 404:
 * the version carries none. See {@link RELEASE_WORKFLOW}.
 */
export function provenanceProblem(
  attestations: unknown,
  version: string,
  sha512Hex: string,
  release: ReleaseSource = TENJIN_RELEASE,
): string | null {
  const list = (attestations as { attestations?: unknown } | null)?.attestations;
  if (!Array.isArray(list)) return 'npm holds no attestations for it';
  const provenance = (list as { predicateType?: unknown; bundle?: unknown }[]).find(
    (a) => a?.predicateType === SLSA_PROVENANCE,
  );
  if (provenance === undefined) return 'npm holds no build provenance for it';
  const payload = (provenance.bundle as { dsseEnvelope?: { payload?: unknown } } | undefined)
    ?.dsseEnvelope?.payload;
  if (typeof payload !== 'string') return 'its provenance carries no statement';
  let statement: {
    predicateType?: unknown;
    subject?: unknown;
    predicate?: { buildDefinition?: { externalParameters?: { workflow?: unknown } } };
  } | null;
  try {
    statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as typeof statement;
  } catch {
    return 'its provenance statement is not JSON';
  }
  if (statement?.predicateType !== SLSA_PROVENANCE) return 'its statement is not SLSA provenance';
  const name = `pkg:npm/${release.name}@${version}`;
  const subject = Array.isArray(statement.subject)
    ? (statement.subject as { name?: unknown; digest?: { sha512?: unknown } }[]).find(
        (s) => s?.name === name,
      )
    : undefined;
  if (subject === undefined) return `its provenance does not name ${name}`;
  const digest = subject.digest?.sha512;
  if (typeof digest !== 'string' || digest.toLowerCase() !== sha512Hex) {
    return 'its provenance names another sha512 than the registry does';
  }
  if (
    !isReleaseWorkflow(
      statement.predicate?.buildDefinition?.externalParameters?.workflow,
      release.workflow,
    )
  ) {
    return `it was built by something other than ${release.owner}'s release workflow on main`;
  }
  return null;
}

/**
 * The registry's attestations for `<release.name>@<version>`, or null when it has
 * none (a 404), from the registry the tarball comes from, with the same fetch,
 * timeout and proxy. Anything else that fails is the network's.
 */
async function attestationsOf(
  version: string,
  o: { timeoutMs: number; fetchImpl: typeof fetch; release: ReleaseSource },
): Promise<unknown> {
  try {
    const res = await o.fetchImpl(`${ATTESTATIONS}/${o.release.name}@${version}`, {
      signal: AbortSignal.timeout(o.timeoutMs),
      headers: { accept: 'application/json' },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as unknown;
  } catch (err) {
    throw new CliError(
      'NETWORK_ERROR',
      `could not read the build provenance of ${o.release.name} ${version} from the npm registry: ${err instanceof Error ? err.message : String(err)}`,
      { fix: REGISTRY_FIX, cause: err },
    );
  }
}

/** A release {@link checkReleaseProvenance} let through: where it is and what it must hash to. */
export interface AttestedRelease {
  /** The tarball's URL, on the registry itself. */
  tarball: string;
  /** `dist.integrity`'s sha512 entry, `sha512-<base64>`. */
  integrity: string;
  /** The same sha512 in hex, as the provenance statement names it. */
  sha512Hex: string;
}

/**
 * The gate every registry release passes before anything is downloaded or
 * installed: the metadata must name a tarball on the registry itself and its
 * sha512, and npm's provenance must show Tenjin's release workflow built that
 * sha512 (see {@link RELEASE_WORKFLOW}), or this throws UPDATE_FAILED and the
 * running version keeps running. Callers: `stageTarball` (`runtime-place.ts`),
 * which then checks the downloaded bytes against the result, and the npm
 * branch of `tenjin update`, which installs that exact version.
 */
export async function checkReleaseProvenance(
  version: string,
  o: { timeoutMs: number; fetchImpl?: typeof fetch; release?: ReleaseSource },
): Promise<AttestedRelease> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const release = o.release ?? TENJIN_RELEASE;
  const registry = `${REGISTRY}/${release.name}`;
  let meta: { dist?: { tarball?: unknown; integrity?: unknown } };
  try {
    const res = await fetchImpl(`${registry}/${version}`, {
      signal: AbortSignal.timeout(o.timeoutMs),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    meta = (await res.json()) as typeof meta;
  } catch (err) {
    throw new CliError(
      'NETWORK_ERROR',
      `could not read ${release.name} ${version} from the npm registry: ${err instanceof Error ? err.message : String(err)}`,
      { fix: REGISTRY_FIX, cause: err },
    );
  }
  const tarball = meta.dist?.tarball;
  const integrity =
    typeof meta.dist?.integrity === 'string'
      ? meta.dist.integrity.split(/\s+/).find((h) => h.startsWith('sha512-'))
      : undefined;
  if (typeof tarball !== 'string' || !tarball.startsWith(`${registry}/-/`)) {
    throw new CliError(
      'UPDATE_FAILED',
      `${release.name} ${version} names a tarball outside the npm registry`,
    );
  }
  if (integrity === undefined) {
    throw new CliError('UPDATE_FAILED', `${release.name} ${version} carries no sha512 integrity`);
  }
  const sha512Hex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
  const problem = provenanceProblem(
    await attestationsOf(version, { timeoutMs: o.timeoutMs, fetchImpl, release }),
    version,
    sha512Hex,
    release,
  );
  if (problem !== null) {
    throw new CliError(
      'UPDATE_FAILED',
      `${release.name} ${version} has no valid build provenance from ${release.owner}'s release workflow (${problem}), so it was not installed`,
      {
        fix: `Nothing to do: the version you have keeps running. ${release.owner} installs only releases npm shows were built by its own release workflow.`,
      },
    );
  }
  return { tarball, integrity, sha512Hex };
}
