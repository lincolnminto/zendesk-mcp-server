import { type Logger, silentLogger } from '../utils/logger';
import { refreshAccessToken, startBrowserAuth } from './browser-oauth';
import { hasImpersonateScope, isReadOnlyScope, requestedScope } from './oauth-scope';
import {
  clearToken as clearPersistedToken,
  loadToken,
  type PersistedToken,
  resolveTokenPath,
  saveToken,
} from './token-persistence';

type StoredToken = PersistedToken;

// Refresh slightly before the real expiry so a request never races a token that
// dies in flight.
const EXPIRY_SKEW_MS = 60_000;

// Period of the background refresh. Zendesk expires access tokens after ~8h of
// inactivity (and ~12h absolute), so refreshing every 4h keeps a long-lived,
// possibly idle stdio session's token alive with comfortable margin.
const SCHEDULED_REFRESH_MS = 4 * 60 * 60 * 1000;

/**
 * Signals that interactive sign-in is required. The message is user-facing: MCP
 * surfaces it as the tool-call error text, so it carries the authorize URL and
 * tells the user to authenticate and retry. Kept as an Error factory (not a
 * class) to match the repo's functional style.
 */
export type AuthRequiredError = Error & { readonly authorizeUrl: string };

export const createAuthRequiredError = (authorizeUrl: string): AuthRequiredError =>
  Object.assign(
    new Error(
      'Zendesk authentication required. A browser window should have opened for you to sign in. ' +
        'If it did not, open this URL in your browser, then retry your request:\n' +
        authorizeUrl,
    ),
    { name: 'AuthRequiredError', authorizeUrl } as const,
  );

export const isAuthRequiredError = (err: unknown): err is AuthRequiredError =>
  err instanceof Error &&
  err.name === 'AuthRequiredError' &&
  typeof (err as AuthRequiredError).authorizeUrl === 'string';

// Compute the absolute expiry (epoch ms) from an OAuth `expires_in` (seconds),
// or `undefined` for a non-expiring token.
export const expiryFrom = (expiresIn: number | undefined): number | undefined =>
  typeof expiresIn === 'number' ? Date.now() + expiresIn * 1000 : undefined;

export const createTokenStore = (
  config: {
    subdomain: string;
    oauthClientId: string;
    callbackPort?: number | undefined;
    /** Sign in with read scopes only, and serve no token that can write. */
    readOnly?: boolean | undefined;
    impersonate?: boolean | undefined;
  },
  logger: Logger = silentLogger,
) => {
  const readOnly = config.readOnly ?? false;
  const impersonate = config.impersonate ?? false;
  const tokenPath = resolveTokenPath(config.subdomain, { readOnly, impersonate });
  const acceptsScope = (scope: unknown): boolean =>
    (!readOnly || isReadOnlyScope(scope)) && (!impersonate || hasImpersonateScope(scope));

  // A read-only store serves only a token whose recorded scope proves it is
  // read-only. A disk record that cannot (written before scopes were recorded,
  // or a read-write file reached through ZENDESK_TOKEN_FILE) is ignored rather
  // than refreshed: a refresh keeps the original grant's scope (RFC 6749 s6).
  // Impersonation likewise requires an explicit impersonate entry, including
  // records reached through a custom token-file override.
  const loadUsableToken = (): StoredToken | undefined => {
    const loaded = loadToken(tokenPath);
    if (loaded && !acceptsScope(loaded.scope)) {
      logger.warn('oauth_token_scope_rejected');
      return undefined;
    }
    return loaded;
  };

  // Seed the in-memory cache from disk so a restart (notably the Cowork-on-Windows
  // process churn) reuses the existing token instead of re-prompting.
  let token: StoredToken | undefined = loadUsableToken();
  if (token) logger.debug('oauth_token_loaded_from_disk');

  // The authorize URL of the in-flight flow (set once the callback server is
  // listening); `undefined` means no flow is currently pending.
  let authorizeUrl: string | undefined;
  // Resolves to the authorize URL while a flow is being started; guards against
  // launching multiple browser flows for concurrent first calls.
  let starting: Promise<string> | undefined;
  // De-dupes concurrent refresh attempts so a burst of expired-token calls
  // triggers a single network round-trip.
  let refreshing: Promise<string | undefined> | undefined;
  // Whether we've already probe-refreshed a token with *unknown* expiry. Stays
  // false only for the disk-loaded token at startup so it's refreshed once, then
  // trusted — see `needsRefresh`.
  let probedUnknownExpiry = false;

  const persist = (t: StoredToken): void => saveToken(tokenPath, t, logger);

  const setToken = (accessToken: string, refreshToken?: string | undefined) => {
    // This testing/embedding setter cannot prove an impersonate grant.
    if (impersonate) return;
    token = { accessToken, refreshToken };
    // A token installed this way has no known expiry and unknown age, like the
    // disk-loaded one: let it be probe-refreshed once rather than inheriting a
    // previous token's "already probed" state (the flag is store-wide).
    probedUnknownExpiry = false;
    persist(token);
  };

  // Whether the cached token must be refreshed before use. A known `expiresAt`
  // uses the skew window; an *unknown* expiry (token minted before Zendesk
  // enabled expiration, or a refresh response without `expires_in`) is probed
  // once — refreshed on first use if it has a refresh token, then trusted so we
  // don't refresh on every call when `expires_in` keeps being omitted.
  const needsRefresh = (t: StoredToken): boolean =>
    typeof t.expiresAt === 'number'
      ? Date.now() >= t.expiresAt - EXPIRY_SKEW_MS
      : t.refreshToken !== undefined && !probedUnknownExpiry;

  // Another process may have rotated the grant since this cache was populated.
  // Use the same scope guard as startup, and probe an adopted unknown-age token
  // independently of any token previously refreshed by this process.
  const adoptRotatedToken = (current: StoredToken): StoredToken | undefined => {
    const loaded = loadUsableToken();
    if (!loaded?.refreshToken || loaded.refreshToken === current.refreshToken) return undefined;
    token = loaded;
    probedUnknownExpiry = false;
    return loaded;
  };

  // Try to silently mint a fresh access token from the stored refresh token.
  // Resolves to the new access token, or `undefined` if there's nothing to
  // refresh / the refresh failed. On failure the on-demand path drops the dead
  // token (so getToken falls back to the browser flow); the background keepalive
  // passes `dropOnFailure: false` because it refreshes preemptively while the
  // access token may still be valid — a transient 5xx/network blip must not wipe
  // a usable token and force needless re-auth.
  const tryRefresh = async (
    current: StoredToken,
    {
      dropOnFailure = true,
      retryOnRotation = true,
    }: { dropOnFailure?: boolean; retryOnRotation?: boolean } = {},
  ): Promise<string | undefined> => {
    if (!current.refreshToken) return undefined;
    try {
      const result = await refreshAccessToken(
        {
          subdomain: config.subdomain,
          oauthClientId: config.oauthClientId,
          refreshToken: current.refreshToken,
        },
        logger,
      );
      // A refresh that omits the scope keeps the original grant's (RFC 6749 s6).
      const scope = result.scope ?? current.scope;
      // Same guard as on sign-in: a refresh can never widen the grant, but the
      // read-only guarantee does not rest on the authorization server honouring that.
      if (readOnly && !isReadOnlyScope(scope)) {
        throw new Error(`Refreshed token scope is broader than read: ${String(scope)}`);
      }
      if (impersonate && !hasImpersonateScope(scope)) {
        throw new Error('Refreshed token does not grant impersonate.');
      }
      // Zendesk rotates the refresh token on every use — persist the new one (or
      // keep the current one if the response omitted it).
      token = {
        accessToken: result.access_token,
        refreshToken: result.refresh_token ?? current.refreshToken,
        expiresAt: expiryFrom(result.expires_in),
        scope,
      };
      // Freshly refreshed: if expiry is still unknown, don't re-probe every call.
      probedUnknownExpiry = true;
      persist(token);
      logger.info('oauth_token_refreshed_cached');
      return token.accessToken;
    } catch (err) {
      logger.warn('oauth_token_refresh_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return recoverRefresh(current, dropOnFailure, retryOnRotation);
    }
  };

  const recoverRefresh = async (
    current: StoredToken,
    dropOnFailure: boolean,
    retryOnRotation: boolean,
  ): Promise<string | undefined> => {
    const rotated = adoptRotatedToken(current);
    if (rotated) {
      if (!needsRefresh(rotated)) return rotated.accessToken;
      // Bound recovery to one additional network attempt. Never delete a
      // different process's record, even if that recovery attempt fails.
      return retryOnRotation
        ? tryRefresh(rotated, { dropOnFailure: false, retryOnRotation: false })
        : undefined;
    }
    // Keepalive failures must preserve a potentially still-valid access token.
    if (dropOnFailure) {
      token = undefined;
      clearPersistedToken(tokenPath, logger);
    }
    return undefined;
  };

  const refreshLatest = (
    current: StoredToken,
    options: { dropOnFailure?: boolean } = {},
  ): Promise<string | undefined> => {
    const adopted = adoptRotatedToken(current);
    if (adopted && !needsRefresh(adopted)) return Promise.resolve(adopted.accessToken);
    return tryRefresh(adopted ?? current, options);
  };

  const beginAuth = (): Promise<string> => {
    logger.info('oauth_auth_start');
    return startBrowserAuth(
      {
        subdomain: config.subdomain,
        oauthClientId: config.oauthClientId,
        callbackPort: config.callbackPort,
        scope: requestedScope(readOnly, impersonate),
      },
      logger,
    )
      .then((started) => {
        authorizeUrl = started.authorizeUrl;
        started.tokenPromise
          .then((result) => {
            // A token response that omits the scope was granted the one requested
            // (RFC 6749 s5.1).
            const scope = result.scope ?? requestedScope(readOnly, impersonate);
            // Check both guarantees on every new grant: read-only must never
            // widen, and impersonation must actually have been granted.
            if (!acceptsScope(scope)) {
              logger.error(
                impersonate ? 'oauth_impersonate_scope_missing' : 'oauth_scope_too_broad',
                { scope },
              );
              return;
            }
            token = {
              accessToken: result.access_token,
              refreshToken: result.refresh_token,
              expiresAt: expiryFrom(result.expires_in),
              scope,
            };
            // Freshly minted: trust it without an immediate probe-refresh.
            probedUnknownExpiry = true;
            persist(token);
            logger.info('oauth_token_cached');
          })
          .catch((err) => {
            logger.warn('oauth_auth_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          })
          .finally(() => {
            // Let the next call start a fresh flow: on success the cached token
            // short-circuits anyway; on failure/timeout we want a clean retry.
            starting = undefined;
            authorizeUrl = undefined;
          });
        return started.authorizeUrl;
      })
      .catch((err) => {
        // The callback server couldn't even start listening (e.g. port in use).
        // Reset so a later call can retry, and surface the underlying error.
        starting = undefined;
        throw err;
      });
  };

  // Silent refresh when a refresh token is available. Concurrent callers share
  // the one in-flight attempt: Zendesk rotates the refresh token on every use,
  // so two competing refreshes would invalidate each other. Returns undefined
  // when there is nothing to refresh with, or when the refresh failed.
  const refreshIfPossible = async (): Promise<string | undefined> => {
    const current = token;
    if (!current?.refreshToken) return undefined;
    if (refreshing === undefined) {
      refreshing = refreshLatest(current).finally(() => {
        refreshing = undefined;
      });
    }
    return refreshing;
  };

  const getToken = async (): Promise<string> => {
    // A refresh already in flight (on-demand or the scheduled background one)
    // owns the next token: wait for it instead of serving a token that's about
    // to be replaced or launching a competing refresh. Zendesk rotates the
    // refresh token on every use, so two concurrent refreshes would invalidate
    // each other — this makes the refresh exclusive.
    // `!== undefined`, not truthiness: `refreshing` is a Promise handle used as
    // a presence flag, and a bare `if (refreshing)` reads as if the promise's
    // resolved value were being tested.
    if (refreshing !== undefined) await refreshing;

    if (token && !needsRefresh(token)) {
      logger.debug('oauth_token_cache_hit');
      return token.accessToken;
    }

    // Expired, near-expiry, or unknown-expiry but refreshable → refresh silently
    // before falling back to a browser prompt.
    const refreshed = await refreshIfPossible();
    if (refreshed) return refreshed;

    if (starting === undefined) {
      starting = beginAuth();
    }

    // Fail fast: don't hold the tool call open for the whole browser flow.
    // Surface the authorize URL so the user can sign in, then retry — the
    // callback server keeps running in the background and caches the token,
    // so the next call succeeds.
    const url = authorizeUrl ?? (await starting);
    throw createAuthRequiredError(url);
  };

  // Backstop for an access token the server rejected mid-life (e.g. revoked).
  // A 401 invalidates the *access* token, not necessarily the refresh token —
  // so keep the latter and just mark the access token expired, letting the next
  // getToken attempt a silent refresh before falling back to the browser. Only
  // when there's no refresh token do we wipe the record entirely.
  const invalidate = (): void => {
    if (token?.refreshToken) {
      // The scope travels with the record: dropping it would make a read-only
      // store distrust its own token after a restart.
      token = {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt: 0,
        scope: token.scope,
      };
      persist(token);
    } else {
      token = undefined;
      clearPersistedToken(tokenPath, logger);
    }
    logger.info('oauth_token_invalidated');
  };

  // Background refresh keeps a long-lived, possibly idle stdio session's token
  // fresh: refreshing every 4h means the first request after a quiet stretch
  // never races a token expired by Zendesk's ~8h inactivity window. Shares the
  // `refreshing` single-flight guard with getToken; a no-op until a refreshable
  // token exists. unref()'d so it never keeps the process (or test runner) alive.
  // stdio-only: HTTP carries a per-session bearer and doesn't use this store.
  const scheduledRefresh = setInterval(() => {
    if (token?.refreshToken && !refreshing) {
      refreshing = refreshLatest(token, { dropOnFailure: false }).finally(() => {
        refreshing = undefined;
      });
    }
  }, SCHEDULED_REFRESH_MS);
  scheduledRefresh.unref?.();

  // Stop the background timer (e.g. on shutdown or in tests). Optional for stdio,
  // where the process exit reclaims the unref'd timer anyway.
  const dispose = (): void => clearInterval(scheduledRefresh);

  return { getToken, setToken, invalidate, dispose };
};
