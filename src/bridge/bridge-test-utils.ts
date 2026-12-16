import { createHash } from 'node:crypto';
import { attestationsFor } from '../lib/fixtures/npm-attestations';

/**
 * A FAKE npm REGISTRY for one `eververb` release, behind the fetch seam: its
 * dist-tags, publish time, version metadata, npm's real attestation shape
 * ({@link attestationsFor}) and the tarball. The real provenance check reads
 * them: nothing here skips it.
 */
export function eververbRegistry(o: {
  version: string;
  tarball: Buffer;
  publishedAt: string;
  workflow?: Record<string, string>;
}): typeof fetch & { urls: string[] } {
  const registry = 'https://registry.npmjs.org';
  const digest = createHash('sha512').update(o.tarball).digest();
  const integrity = `sha512-${digest.toString('base64')}`;
  const tarballUrl = `${registry}/eververb/-/eververb-${o.version}.tgz`;
  const attestations = attestationsFor(
    o.version,
    digest.toString('hex'),
    { repository: 'https://github.com/BackTrackCo/eververb-cli', ...o.workflow },
    'eververb',
  );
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
    [`${registry}/-/npm/v1/attestations/eververb@${o.version}`]: () => Response.json(attestations),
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
