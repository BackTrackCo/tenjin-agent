import { describe, it, expect } from 'vitest';
import pkg from '../../package.json';
import { PRODUCTION_HOST, PRODUCTION_ORIGIN, SITE_ORIGIN } from './production-origin';
import { CONFIG_DEFAULTS } from './config';
import { EVERVERB_USER_AGENT } from './client-meta';

/**
 * Every module that ships the production origin reads it from here. These pin
 * the copies a flip could leave behind: the config default and the User-Agent.
 */
describe('PRODUCTION_ORIGIN', () => {
  it('is a bare https origin, and the host is derived from it', () => {
    const url = new URL(PRODUCTION_ORIGIN);
    expect(url.protocol).toBe('https:');
    // A path, trailing slash, query, or port would survive every consumer here
    // and then break the ones that concatenate (`${origin}/api/fund/link`).
    expect(PRODUCTION_ORIGIN).toBe(url.origin);
    expect(PRODUCTION_HOST).toBe(url.host);
  });

  it('is the shipped config default for baseUrl', () => {
    expect(CONFIG_DEFAULTS.baseUrl).toBe(PRODUCTION_ORIGIN);
  });

  it('is the origin in the User-Agent comment', () => {
    expect(EVERVERB_USER_AGENT.endsWith(` (+${PRODUCTION_ORIGIN})`)).toBe(true);
  });
});

describe('SITE_ORIGIN', () => {
  it('is the origin of the homepage npm shows on the package page', () => {
    // JSON, so it cannot import the constant; pin it here instead. A stale
    // homepage is the one copy of the site a published release advertises to
    // people who never run the CLI.
    expect(new URL(pkg.homepage).origin).toBe(SITE_ORIGIN);
    expect(SITE_ORIGIN).toBe(new URL(SITE_ORIGIN).origin);
  });
});
