/**
 * The one place the production API origin is written down: the Tenjin server
 * EverVerb shares with Tenjin, so both CLIs reach the same wallet, channels and
 * fund page. Every shipped default, fallback and identity string that names the
 * server derives from here; `production-origin.test.ts` checks the config
 * default and the User-Agent against it.
 *
 * This is NOT the base URL a command talks to. Ordinary requests resolve
 * `baseUrl` through config/flag/env precedence (`CONFIG_DEFAULTS.baseUrl` merely
 * starts from this value); `fund` alone pins production with no override surface
 * at all (owner decision, 2026-08-12) because its mint signs with the wallet key.
 * `fund.test.ts` and `client-meta.test.ts` each hold their own written-out copy,
 * so flipping this line alone reds the suite instead of moving the money path.
 */
export const PRODUCTION_ORIGIN = 'https://tenjin.sh';

/**
 * The bare host, for prose and messages that name the server rather than link
 * to it. Derived, not written twice: a flip cannot leave the two disagreeing.
 */
export const PRODUCTION_HOST = new URL(PRODUCTION_ORIGIN).host;

/**
 * EverVerb's site: the homepage, the installer, the terms and the pages people
 * read. Never an API call or the fund page; those go to {@link PRODUCTION_ORIGIN}.
 */
export const SITE_ORIGIN = 'https://eververb.com';
