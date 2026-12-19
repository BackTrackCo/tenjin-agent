import { LockTimeoutError } from '../../lib/lock';
import type { KeyScheme, SignIn } from '../decision';
import { accountFetch } from './fetch';
import { said } from './said';
import {
  readVault,
  readVaultHeader,
  rewriteVault,
  withVaultLock,
  type VaultDeps,
  type VaultHeader,
  type VaultRead,
  type VaultSecret,
} from './vault';

/**
 * THE CREDENTIAL A CALL ON A CONNECTED ACCOUNT SENDS, fresh.
 * A pasted key is sent as its scheme says (`Bearer <key>`, fal's
 * `Key <id>:<secret>`); a sign-in's access token as `Bearer`, refreshed first
 * when it is within {@link REFRESH_SKEW_MS} of expiring, or when the account
 * just refused it.
 *
 * A REFRESH IS ONE AT A TIME, ACROSS PROCESSES. Firecrawl's refresh tokens
 * work once, and every `eververb mcp` a session starts can call the same
 * account, so a refresh runs under the account's lock beside the vault, the
 * one connect and disconnect hold too (`vault.ts`), and reads the vault again
 * inside it: a token another process, or another call in this one, already
 * rotated is used as it is, never refreshed a second time. Waiting for the
 * lock and the token request are both bounded, and a refusal never leaves the
 * lock behind. A refresh whose sign-in was replaced or removed while it ran
 * (past a lock removed by hand) writes nothing.
 *
 * A REFRESH THE AUTHORIZATION SERVER REFUSES marks the vault `expired`, so
 * every later call refuses at once with the reconnect step and sends nothing;
 * one that could not reach it changes nothing. Nothing here opens a browser:
 * only `eververb connect` signs in.
 */

/** Why a call on an account did not run, or did not finish. */
export type RefusalReason =
  /** No sign-in for this account on this machine. */
  | 'not_connected'
  /** The sign-in or key was refused, or can no longer be read: reconnect. */
  | 'signin_expired'
  /** The OS store that holds the vault's key did not answer. */
  | 'store_locked'
  /** The account's plan or credit ran out. */
  | 'credit'
  /** The account's rate limit. */
  | 'rate_limited'
  /** Another process held the refresh past the wait. */
  | 'busy'
  /** The account's server, or its sign-in server, could not be reached. */
  | 'unreachable';

export class AccountRefusal extends Error {
  constructor(
    readonly reason: RefusalReason,
    /** A bounded line of what the other side said, or a path to act on. */
    readonly detail?: string,
  ) {
    super(`the account refused the call (${reason})`);
    this.name = 'AccountRefusal';
  }
}

export interface CredentialDeps extends VaultDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The token request's own deadline. */
  requestTimeoutMs?: number;
}

export interface AccountCredential {
  kind: SignIn;
  /** The request headers that carry it: `authorization` alone. */
  headers: Record<string, string>;
  /** What was sent, so a refusal can name the one it refused. */
  sent: string;
  /** The server it is for: the address sealed into the vault with it (its
   *  header is the cipher's additional data, so only a vault that opened gives
   *  one). A call goes here and nowhere else, whatever a descriptor in the
   *  config file says. */
  mcpUrl: string;
  /** The user typed `mcpUrl` at connect, as the vault's header says. */
  typed?: true;
}

/** A token this close to its expiry is refreshed before it is sent. */
export const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** What the authorization server says when a refresh can never work again. */
const DEAD_GRANT = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

const tokenOf = (secret: VaultSecret, field: 'access_token' | 'refresh_token') => {
  const value = secret.tokens?.[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

function expiring(header: VaultHeader, now: number): boolean {
  if (header.expiresAt === undefined) return false;
  const at = Date.parse(header.expiresAt);
  return !Number.isFinite(at) || at - now <= REFRESH_SKEW_MS;
}

/** The headers a credential is sent in: `authorization` alone, a token as
 *  `Bearer <token>` and a key as its scheme says. */
export function authHeader(scheme: KeyScheme, value: string): Record<string, string> {
  return { authorization: `${scheme} ${value}` };
}

/** When tokens a sign-in or a refresh handed back expire, or undefined when
 *  they name no time ahead (none, or none past `obtainedAt`): such a token is
 *  refreshed only once the account refuses it. */
export function expiresAtOf(
  tokens: { expires_in?: unknown },
  obtainedAt: number,
): string | undefined {
  const expiresIn = tokens.expires_in;
  return typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(obtainedAt + expiresIn * 1_000).toISOString()
    : undefined;
}

function bearer(token: string, header: VaultHeader): AccountCredential {
  return {
    kind: 'oauth',
    headers: authHeader('Bearer', token),
    sent: token,
    mcpUrl: header.mcpUrl,
    ...(header.typed === true ? { typed: true as const } : {}),
  };
}

/** How much of what the other side said a refusal keeps. */
const SAID_CHARS = 200;

/** The account's sign-in, opened: refused when it is not on this machine,
 *  can't be read or opened, or was marked expired. */
async function openVault(
  id: string,
  label: string,
  deps: CredentialDeps,
): Promise<{ header: VaultHeader; secret: VaultSecret }> {
  let vault: VaultRead;
  try {
    vault = await readVault(id, label, deps);
  } catch (err) {
    throw new AccountRefusal('store_locked', said(err, SAID_CHARS));
  }
  if (vault.status === 'absent') throw new AccountRefusal('not_connected');
  if (vault.status === 'unreadable' || vault.header.state === 'expired')
    throw new AccountRefusal('signin_expired');
  return vault;
}

/**
 * The credential for account `id`, refreshed where it must be. `refused` is
 * the credential the account just answered 401 to: it is never sent again.
 */
export async function accountCredential(
  id: string,
  label: string,
  deps: CredentialDeps,
  opts: { refused?: string } = {},
): Promise<AccountCredential> {
  const now = deps.now?.() ?? Date.now();
  const { header, secret } = await openVault(id, label, deps);
  if (header.kind === 'key') {
    const key = secret.apiKey;
    // A key the account refused stays refused: only the user has a new one.
    if (key === undefined || key === opts.refused) throw new AccountRefusal('signin_expired');
    return {
      kind: 'key',
      headers: authHeader(secret.keyScheme ?? 'Bearer', key),
      sent: key,
      mcpUrl: header.mcpUrl,
      ...(header.typed === true ? { typed: true as const } : {}),
    };
  }
  const token = tokenOf(secret, 'access_token');
  if (token !== undefined && token !== opts.refused && !expiring(header, now))
    return bearer(token, header);
  return refreshUnderLock(id, label, deps, token, opts.refused);
}

/**
 * THE REFRESH ITSELF, under the cross-process lock. `stale` is the token this
 * process meant to replace: a vault that holds another, still fresh, was
 * rotated by someone else while this one waited.
 */
async function refreshUnderLock(
  id: string,
  label: string,
  deps: CredentialDeps,
  stale: string | undefined,
  refused: string | undefined,
): Promise<AccountCredential> {
  try {
    return await withVaultLock(id, deps, async () => {
      const now = deps.now?.() ?? Date.now();
      const { header, secret } = await openVault(id, label, deps);
      const current = tokenOf(secret, 'access_token');
      if (
        current !== undefined &&
        current !== stale &&
        current !== refused &&
        !expiring(header, now)
      )
        return bearer(current, header);
      return refreshed(id, label, header, secret, deps, now);
    });
  } catch (err) {
    if (err instanceof LockTimeoutError) throw new AccountRefusal('busy', err.lockPath);
    throw err;
  }
}

async function refreshed(
  id: string,
  label: string,
  header: VaultHeader,
  secret: VaultSecret,
  deps: CredentialDeps,
  now: number,
): Promise<AccountCredential> {
  // THE SIGN-IN THIS REFRESH STARTED FROM must still be the saved one: a
  // reconnect or disconnect that got in while it ran is never overwritten
  // with the old sign-in's tokens, nor marked expired for its refused grant.
  const replaced = async (): Promise<void> => {
    const saved = await readVaultHeader(deps.dataDir, id).catch(() => null);
    if (saved?.connectedAt !== header.connectedAt || saved.kind !== header.kind)
      throw new AccountRefusal('busy');
  };
  const expire = async (): Promise<never> => {
    await replaced();
    // Best effort: the refusal stands whether or not the mark is written.
    await rewriteVault(id, label, { ...header, state: 'expired' }, secret, deps).catch(
      () => undefined,
    );
    throw new AccountRefusal('signin_expired');
  };
  const refreshToken = tokenOf(secret, 'refresh_token');
  const discovery = secret.discoveryState ?? {};
  const serverUrl = discovery.authorizationServerUrl;
  const client = secret.clientInformation;
  if (refreshToken === undefined || typeof serverUrl !== 'string' || client === undefined)
    return expire();
  const resource = (discovery.resourceMetadata as { resource?: unknown } | undefined)?.resource;
  const fetchImpl =
    deps.fetchImpl ?? accountFetch({ mcpUrl: header.mcpUrl, typed: header.typed === true });
  const timeout = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const sdk = await import('@modelcontextprotocol/sdk/client/auth.js');
  let tokens: Record<string, unknown>;
  try {
    tokens = (await sdk.refreshAuthorization(serverUrl, {
      ...(discovery.authorizationServerMetadata !== undefined
        ? {
            metadata: discovery.authorizationServerMetadata as Parameters<
              typeof sdk.refreshAuthorization
            >[1]['metadata'],
          }
        : {}),
      clientInformation: client as Parameters<
        typeof sdk.refreshAuthorization
      >[1]['clientInformation'],
      refreshToken,
      ...(typeof resource === 'string' ? { resource } : {}),
      fetchFn: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout) }),
    })) as Record<string, unknown>;
  } catch (err) {
    const code = (err as { errorCode?: unknown } | null)?.errorCode;
    if (typeof code === 'string' && DEAD_GRANT.has(code)) return expire();
    throw new AccountRefusal('unreachable', said(err, SAID_CHARS));
  }
  const access = typeof tokens.access_token === 'string' ? tokens.access_token : undefined;
  if (access === undefined || access.length === 0) return expire();
  const expiresAt = expiresAtOf(tokens, now);
  // The issuer the sign-in recorded stays with the tokens: a later refresh
  // goes back to the server that issued them, and only there.
  const issuer = secret.tokens?.issuer;
  const rest: Omit<VaultHeader, 'expiresAt'> & { expiresAt?: string } = { ...header };
  delete rest.expiresAt;
  await replaced();
  await rewriteVault(
    id,
    label,
    { ...rest, ...(expiresAt !== undefined ? { expiresAt } : {}), state: 'ok' },
    {
      ...secret,
      tokens: { ...tokens, ...(issuer !== undefined ? { issuer } : {}) },
      obtainedAt: now,
    },
    deps,
  );
  return bearer(access, header);
}
