import { createHash } from 'node:crypto';
import { ALPHA32_ATTESTATIONS } from '../lib/fixtures/npm-attestations';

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
