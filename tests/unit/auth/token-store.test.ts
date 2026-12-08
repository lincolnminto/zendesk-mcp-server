import { beforeEach, describe, expect, it, vi } from 'vitest';

interface TokenResult {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

const startBrowserAuthMock =
  vi.fn<
    (config: { subdomain: string; oauthClientId: string }) => Promise<{
      authorizeUrl: string;
      tokenPromise: Promise<TokenResult>;
    }>
  >();

const refreshAccessTokenMock =
  vi.fn<
    (config: {
      subdomain: string;
      oauthClientId: string;
      refreshToken: string;
    }) => Promise<TokenResult>
  >();

vi.mock('../../../src/auth/browser-oauth', () => ({
  startBrowserAuth: (config: { subdomain: string; oauthClientId: string }) =>
    startBrowserAuthMock(config),
  refreshAccessToken: (config: {
    subdomain: string;
    oauthClientId: string;
    refreshToken: string;
  }) => refreshAccessTokenMock(config),
}));

// Persistence is mocked so the unit tests never touch the real filesystem; the
// store's disk interactions are asserted through these spies.
const loadTokenMock = vi.fn<() => unknown>();
const saveTokenMock = vi.fn();
const clearTokenMock = vi.fn();
const resolveTokenPathMock = vi.fn((..._args: unknown[]) => '/tmp/fake-token.json');

vi.mock('../../../src/auth/token-persistence', () => ({
  resolveTokenPath: (...args: unknown[]) => resolveTokenPathMock(...args),
  loadToken: (...args: unknown[]) => loadTokenMock(...(args as [])),
  saveToken: (...args: unknown[]) => saveTokenMock(...args),
  clearToken: (...args: unknown[]) => clearTokenMock(...args),
}));

// Imported after vi.mock so the mocked deps are bound.
const { createTokenStore, isAuthRequiredError } = await import('../../../src/auth/token-store');

const CONFIG = { subdomain: 'testsubdomain', oauthClientId: 'test_client' };
// What each mode asks Zendesk for at sign-in (src/auth/oauth-scope.ts).
const RW_SCOPE = 'read write side_conversations:read side_conversations:write';
const RO_SCOPE = 'read side_conversations:read';
const AUTH_URL = 'https://testsubdomain.zendesk.com/oauth/authorizations/new?client_id=test_client';

// A started-auth result whose token promise the test controls.
const deferredStarted = () => {
  let resolveToken!: (t: TokenResult) => void;
  let rejectToken!: (e: unknown) => void;
  const tokenPromise = new Promise<TokenResult>((res, rej) => {
    resolveToken = res;
    rejectToken = rej;
  });
  return { started: { authorizeUrl: AUTH_URL, tokenPromise }, resolveToken, rejectToken };
};

// Flush the microtask + immediate queue so the store's token-promise handlers run.
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('createTokenStore', () => {
  beforeEach(() => {
    startBrowserAuthMock.mockReset();
    refreshAccessTokenMock.mockReset();
    loadTokenMock.mockReset();
    loadTokenMock.mockReturnValue(undefined);
    saveTokenMock.mockReset();
    saveTokenMock.mockImplementation((_path, record) => loadTokenMock.mockReturnValue(record));
    clearTokenMock.mockReset();
    clearTokenMock.mockImplementation(() => loadTokenMock.mockReturnValue(undefined));
    resolveTokenPathMock.mockClear();
  });

  describe('impersonate opt-in', () => {
    const config = { ...CONFIG, impersonate: true };
    it.each([undefined, 'read write', 'impersonate:read', 123])(
      'ignores stored scope %s and requests impersonate',
      async (scope) => {
        loadTokenMock.mockReturnValue({
          accessToken: 'unusable',
          refreshToken: 'old-refresh',
          scope,
        });
        const deferred = deferredStarted();
        startBrowserAuthMock.mockResolvedValue(deferred.started);
        const store = createTokenStore(config);
        try {
          await expect(store.getToken()).rejects.toMatchObject({ name: 'AuthRequiredError' });
          expect(resolveTokenPathMock).toHaveBeenCalledWith(CONFIG.subdomain, {
            readOnly: false,
            impersonate: true,
          });
          expect(refreshAccessTokenMock).not.toHaveBeenCalled();
          expect(startBrowserAuthMock).toHaveBeenCalledWith(
            expect.objectContaining({ scope: `${RW_SCOPE} impersonate` }),
          );
          deferred.resolveToken({ access_token: 'granted', scope: `${RW_SCOPE} impersonate` });
          await flush();
          await expect(store.getToken()).resolves.toBe('granted');
        } finally {
          store.dispose();
        }
      },
    );

    it('does not serve a minted token missing impersonate', async () => {
      const deferred = deferredStarted();
      startBrowserAuthMock.mockResolvedValue(deferred.started);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const store = createTokenStore(config, logger as never);
      try {
        await expect(store.getToken()).rejects.toMatchObject({ name: 'AuthRequiredError' });
        deferred.resolveToken({ access_token: 'wrong-scope', scope: RW_SCOPE });
        await flush();
        expect(logger.error).toHaveBeenCalledWith('oauth_impersonate_scope_missing', {
          scope: RW_SCOPE,
        });
        expect(saveTokenMock).not.toHaveBeenCalled();
        await expect(store.getToken()).rejects.toMatchObject({ name: 'AuthRequiredError' });
      } finally {
        store.dispose();
      }
    });

    it('does not serve a refreshed token missing impersonate', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'refresh',
        expiresAt: 0,
        scope: `${RW_SCOPE} impersonate`,
      });
      refreshAccessTokenMock.mockResolvedValue({ access_token: 'wrong-scope', scope: RW_SCOPE });
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const store = createTokenStore(config, logger as never);
      try {
        await expect(store.getToken()).rejects.toMatchObject({ name: 'AuthRequiredError' });
        expect(logger.warn).toHaveBeenCalledWith('oauth_token_refresh_failed', {
          error: 'Refreshed token does not grant impersonate.',
        });
        expect(saveTokenMock).not.toHaveBeenCalled();
      } finally {
        store.dispose();
      }
    });

    it('does not serve a token installed without a recorded scope', async () => {
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      const store = createTokenStore(config);
      try {
        store.setToken('unscoped');
        await expect(store.getToken()).rejects.toMatchObject({ name: 'AuthRequiredError' });
      } finally {
        store.dispose();
      }
    });
  });

  it('returns a token set via setToken without triggering the browser flow', async () => {
    const store = createTokenStore(CONFIG);
    store.setToken('preset-token');

    await expect(store.getToken()).resolves.toBe('preset-token');
    expect(startBrowserAuthMock).not.toHaveBeenCalled();
    expect(saveTokenMock).toHaveBeenCalled();
  });

  it('fails fast with the authorize URL when no token is present', async () => {
    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
    const store = createTokenStore(CONFIG);

    const err = await store.getToken().catch((e) => e);
    expect(isAuthRequiredError(err)).toBe(true);
    expect((err as { authorizeUrl: string }).authorizeUrl).toBe(AUTH_URL);
    expect((err as Error).message).toContain(AUTH_URL);
    expect(startBrowserAuthMock).toHaveBeenCalledWith(
      expect.objectContaining({ subdomain: CONFIG.subdomain, oauthClientId: CONFIG.oauthClientId }),
    );
  });

  it('returns the cached token once the background flow completes, then retry succeeds', async () => {
    const { started, resolveToken } = deferredStarted();
    startBrowserAuthMock.mockResolvedValue(started);
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).rejects.toThrow('authentication required');

    resolveToken({ access_token: 'fresh-token', refresh_token: 'refresh-abc' });
    await flush();

    await expect(store.getToken()).resolves.toBe('fresh-token');
    expect(startBrowserAuthMock).toHaveBeenCalledTimes(1);
  });

  it('persists the token to disk after the background flow completes', async () => {
    const { started, resolveToken } = deferredStarted();
    startBrowserAuthMock.mockResolvedValue(started);
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).rejects.toThrow('authentication required');
    resolveToken({ access_token: 'fresh-token', refresh_token: 'refresh-abc' });
    await flush();

    expect(saveTokenMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ accessToken: 'fresh-token', refreshToken: 'refresh-abc' }),
      expect.anything(),
    );
  });

  it('starts only one browser flow for concurrent first calls', async () => {
    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
    const store = createTokenStore(CONFIG);

    const results = await Promise.allSettled([store.getToken(), store.getToken()]);

    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    for (const r of results) {
      expect(isAuthRequiredError((r as PromiseRejectedResult).reason)).toBe(true);
    }
    expect(startBrowserAuthMock).toHaveBeenCalledTimes(1);
  });

  it('restarts the flow after a failed/timed-out attempt', async () => {
    const first = deferredStarted();
    startBrowserAuthMock
      .mockResolvedValueOnce(first.started)
      .mockResolvedValueOnce(deferredStarted().started);
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).rejects.toThrow('authentication required');
    first.rejectToken(new Error('user closed browser'));
    await flush();

    await expect(store.getToken()).rejects.toThrow('authentication required');
    expect(startBrowserAuthMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces a start failure (e.g. port in use) and allows a later retry', async () => {
    startBrowserAuthMock
      .mockRejectedValueOnce(new Error('listen EADDRINUSE'))
      .mockResolvedValueOnce(deferredStarted().started);
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).rejects.toThrow('EADDRINUSE');
    await expect(store.getToken()).rejects.toThrow('authentication required');
    expect(startBrowserAuthMock).toHaveBeenCalledTimes(2);
  });

  it('reuses a token loaded from disk without starting a browser flow', async () => {
    loadTokenMock.mockReturnValue({ accessToken: 'disk-token' });
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).resolves.toBe('disk-token');
    expect(startBrowserAuthMock).not.toHaveBeenCalled();
  });

  it('forwards the configured callback port to the browser flow', async () => {
    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
    const store = createTokenStore({ ...CONFIG, callbackPort: 51000 });

    await store.getToken().catch(() => {});
    expect(startBrowserAuthMock).toHaveBeenCalledWith(
      expect.objectContaining({ callbackPort: 51000 }),
    );
  });

  it('refreshes silently when the cached token is expired, persisting the rotated refresh token', async () => {
    loadTokenMock.mockReturnValue({
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: Date.now() - 1000,
    });
    refreshAccessTokenMock.mockResolvedValue({
      access_token: 'new',
      refresh_token: 'r2',
      expires_in: 3600,
    });
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).resolves.toBe('new');
    expect(refreshAccessTokenMock).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'r1' }),
    );
    expect(saveTokenMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ accessToken: 'new', refreshToken: 'r2' }),
      expect.anything(),
    );
    expect(startBrowserAuthMock).not.toHaveBeenCalled();
  });

  it.each(['valid', 'expired', 'unknown'] as const)(
    'adopts a %s token rotated on disk before refreshing',
    async (expiry) => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: 0,
        scope: 'read',
      });
      const sharedStore = createTokenStore({ ...CONFIG, readOnly: true });
      loadTokenMock.mockReturnValue({
        accessToken: 'other-process',
        refreshToken: 'r2',
        scope: 'read',
        expiresAt: { unknown: undefined, valid: Date.now() + 3600_000, expired: 0 }[expiry],
      });
      refreshAccessTokenMock.mockResolvedValue({ access_token: 'refreshed', refresh_token: 'r3' });

      await expect(sharedStore.getToken()).resolves.toBe(
        expiry === 'valid' ? 'other-process' : 'refreshed',
      );
      expect(refreshAccessTokenMock).toHaveBeenCalledTimes(expiry === 'valid' ? 0 : 1);
      if (expiry !== 'valid') {
        expect(refreshAccessTokenMock).toHaveBeenCalledWith(
          expect.objectContaining({ refreshToken: 'r2' }),
        );
      }
      expect(clearTokenMock).not.toHaveBeenCalled();
      expect(startBrowserAuthMock).not.toHaveBeenCalled();
      sharedStore.dispose();
    },
  );

  it.each(['valid', 'expired', 'unknown'] as const)(
    'adopts a %s token rotated on disk during a failed refresh without clearing it',
    async (expiry) => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: 0,
        scope: 'read',
      });
      const store = createTokenStore({ ...CONFIG, readOnly: true });
      refreshAccessTokenMock
        .mockImplementationOnce(async () => {
          loadTokenMock.mockReturnValue({
            accessToken: 'other-process',
            refreshToken: 'r2',
            scope: 'read',
            expiresAt: { unknown: undefined, valid: Date.now() + 3600_000, expired: 0 }[expiry],
          });
          throw new Error('invalid_grant');
        })
        .mockResolvedValueOnce({ access_token: 'refreshed', refresh_token: 'r3' });

      await expect(store.getToken()).resolves.toBe(
        expiry === 'valid' ? 'other-process' : 'refreshed',
      );
      expect(refreshAccessTokenMock).toHaveBeenCalledTimes(expiry === 'valid' ? 1 : 2);
      if (expiry !== 'valid') {
        expect(refreshAccessTokenMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ refreshToken: 'r2' }),
        );
      }
      expect(clearTokenMock).not.toHaveBeenCalled();
      expect(startBrowserAuthMock).not.toHaveBeenCalled();
      store.dispose();
    },
  );

  it.each([undefined, { accessToken: 'no-refresh' }])(
    'refreshes the cached grant when disk has no refresh token: %s',
    async (disk) => {
      loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 });
      const store = createTokenStore(CONFIG);
      loadTokenMock.mockReturnValue(disk);
      refreshAccessTokenMock.mockResolvedValue({ access_token: 'new' });

      await expect(store.getToken()).resolves.toBe('new');
      expect(refreshAccessTokenMock).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'r1' }),
      );
      store.dispose();
    },
  );

  it('bounds recovery after rotation to one extra attempt and preserves the other process record', async () => {
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 });
    const store = createTokenStore(CONFIG);
    refreshAccessTokenMock.mockImplementation(async ({ refreshToken }) => {
      loadTokenMock.mockReturnValue({
        accessToken: 'expired',
        refreshToken: refreshToken === 'r1' ? 'r2' : 'r3',
        expiresAt: 0,
      });
      throw new Error('invalid_grant');
    });
    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);

    await expect(store.getToken()).rejects.toThrow('authentication required');
    expect(refreshAccessTokenMock).toHaveBeenCalledTimes(2);
    expect(clearTokenMock).not.toHaveBeenCalled();
    store.dispose();
  });

  it('preserves the rotated disk record when its recovery refresh also fails', async () => {
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 });
    const store = createTokenStore(CONFIG);
    refreshAccessTokenMock
      .mockImplementationOnce(async () => {
        loadTokenMock.mockReturnValue({ accessToken: 'expired', refreshToken: 'r2', expiresAt: 0 });
        throw new Error('invalid_grant');
      })
      .mockRejectedValueOnce(new Error('503'));
    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);

    await expect(store.getToken()).rejects.toThrow('authentication required');
    expect(refreshAccessTokenMock).toHaveBeenCalledTimes(2);
    expect(clearTokenMock).not.toHaveBeenCalled();
    store.dispose();
  });

  it('probes an adopted unknown-expiry record even after probing an earlier grant', async () => {
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1' });
    refreshAccessTokenMock.mockResolvedValueOnce({ access_token: 'first', refresh_token: 'r2' });
    const store = createTokenStore(CONFIG);
    await expect(store.getToken()).resolves.toBe('first');
    store.invalidate();
    loadTokenMock.mockReturnValue({ accessToken: 'other-process', refreshToken: 'r3' });
    refreshAccessTokenMock.mockResolvedValueOnce({ access_token: 'second', refresh_token: 'r4' });

    await expect(store.getToken()).resolves.toBe('second');
    expect(refreshAccessTokenMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ refreshToken: 'r3' }),
    );
    store.dispose();
  });

  it.each([false, true])(
    'rejects a broader disk scope during refresh (after failure: %s)',
    async (afterFailure) => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: 0,
        scope: 'read',
      });
      const store = createTokenStore({ ...CONFIG, readOnly: true });
      const broad = {
        accessToken: 'broad',
        refreshToken: 'r2',
        expiresAt: Date.now() + 3600_000,
        scope: 'read write',
      };
      if (afterFailure) {
        refreshAccessTokenMock.mockImplementationOnce(async () => {
          loadTokenMock.mockReturnValue(broad);
          throw new Error('invalid_grant');
        });
        startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
        await expect(store.getToken()).rejects.toThrow('authentication required');
        expect(clearTokenMock).toHaveBeenCalledTimes(1);
      } else {
        loadTokenMock.mockReturnValue(broad);
        refreshAccessTokenMock.mockResolvedValue({ access_token: 'safe', scope: 'read' });
        await expect(store.getToken()).resolves.toBe('safe');
      }
      expect(refreshAccessTokenMock).toHaveBeenCalledTimes(1);
      expect(refreshAccessTokenMock).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'r1' }),
      );
      store.dispose();
    },
  );

  it('falls back to the browser flow when the same on-disk refresh token is rejected', async () => {
    loadTokenMock.mockReturnValue({
      accessToken: 'old',
      refreshToken: 'bad',
      expiresAt: Date.now() - 1000,
    });
    refreshAccessTokenMock.mockRejectedValue(
      new Error('Token refresh failed (400): invalid_grant'),
    );
    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
    const store = createTokenStore(CONFIG);

    const err = await store.getToken().catch((e) => e);
    expect(isAuthRequiredError(err)).toBe(true);
    expect(clearTokenMock).toHaveBeenCalledWith(expect.any(String), expect.anything());
    expect(startBrowserAuthMock).toHaveBeenCalledTimes(1);
  });

  it('invalidate drops the in-memory and persisted token when there is no refresh token', async () => {
    loadTokenMock.mockReturnValue({ accessToken: 'live' });
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).resolves.toBe('live');

    store.invalidate();
    expect(clearTokenMock).toHaveBeenCalledWith(expect.any(String), expect.anything());

    startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
    await expect(store.getToken()).rejects.toThrow('authentication required');
  });

  it('invalidate keeps the refresh token so the next call can refresh silently', async () => {
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1' });
    refreshAccessTokenMock.mockResolvedValue({ access_token: 'new', refresh_token: 'r2' });
    const store = createTokenStore(CONFIG);

    store.invalidate();
    // The record is preserved (persisted), not cleared.
    expect(clearTokenMock).not.toHaveBeenCalled();
    expect(saveTokenMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ refreshToken: 'r1', expiresAt: 0 }),
      expect.anything(),
    );

    // The next call recovers via silent refresh rather than a browser prompt.
    await expect(store.getToken()).resolves.toBe('new');
    expect(refreshAccessTokenMock).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'r1' }),
    );
    expect(startBrowserAuthMock).not.toHaveBeenCalled();
  });

  it('proactively refreshes a stored token with no expiresAt before serving it', async () => {
    // A token minted before Zendesk enabled expiration has no expiresAt; it must
    // be refreshed ahead of use, not served until a 401 forces recovery.
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1' });
    refreshAccessTokenMock.mockResolvedValue({
      access_token: 'new',
      refresh_token: 'r2',
      expires_in: 3600,
    });
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).resolves.toBe('new');
    expect(refreshAccessTokenMock).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'r1' }),
    );
    expect(startBrowserAuthMock).not.toHaveBeenCalled();
  });

  it('probe-refreshes an unknown-expiry token only once, then trusts it', async () => {
    // Refresh response also omits expires_in → the new token still has no
    // expiresAt. We must not refresh on every subsequent call.
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1' });
    refreshAccessTokenMock.mockResolvedValue({ access_token: 'new', refresh_token: 'r2' });
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).resolves.toBe('new');
    await expect(store.getToken()).resolves.toBe('new');
    expect(refreshAccessTokenMock).toHaveBeenCalledTimes(1);
  });

  it('probe-refreshes a token set via setToken even after an earlier probe', async () => {
    // The disk token gets probe-refreshed once, marking the store's probe state.
    // A token later installed via setToken has unknown age, so it must be probed
    // too — the probe state must not leak across tokens.
    loadTokenMock.mockReturnValue({ accessToken: 'old', refreshToken: 'r1' });
    refreshAccessTokenMock.mockResolvedValueOnce({
      access_token: 'refreshed',
      refresh_token: 'r2',
      expires_in: 3600,
    });
    const store = createTokenStore(CONFIG);

    await expect(store.getToken()).resolves.toBe('refreshed');

    refreshAccessTokenMock.mockResolvedValueOnce({
      access_token: 'reprobed',
      refresh_token: 'r4',
      expires_in: 3600,
    });
    store.setToken('preset', 'r3');

    await expect(store.getToken()).resolves.toBe('reprobed');
    expect(refreshAccessTokenMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ refreshToken: 'r3' }),
    );
  });

  it('coalesces concurrent refreshes into a single network round-trip', async () => {
    // Zendesk rotates the refresh token on every use, so two concurrent refreshes
    // would invalidate each other — the refresh must be exclusive.
    loadTokenMock.mockReturnValue({
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: Date.now() - 1000,
    });
    let resolveRefresh!: (r: TokenResult) => void;
    refreshAccessTokenMock.mockReturnValue(
      new Promise<TokenResult>((res) => {
        resolveRefresh = res;
      }),
    );
    const store = createTokenStore(CONFIG);

    const calls = Promise.all([store.getToken(), store.getToken(), store.getToken()]);
    resolveRefresh({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 });

    await expect(calls).resolves.toEqual(['new', 'new', 'new']);
    expect(refreshAccessTokenMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes in the background before an idle token can go stale', async () => {
    vi.useFakeTimers();
    try {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        // Far from expiry, so getToken alone would never refresh.
        expiresAt: Date.now() + 12 * 60 * 60 * 1000,
      });
      refreshAccessTokenMock.mockResolvedValue({
        access_token: 'new',
        refresh_token: 'r2',
        expires_in: 3600,
      });
      const store = createTokenStore(CONFIG);

      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);

      expect(refreshAccessTokenMock).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'r1' }),
      );
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('keepalive adopts a newer disk record (expired: %s)', async (expired) => {
    vi.useFakeTimers();
    const store = (() => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: Date.now() + 12 * 3600_000,
      });
      return createTokenStore(CONFIG);
    })();
    try {
      loadTokenMock.mockReturnValue({
        accessToken: 'other-process',
        refreshToken: 'r2',
        expiresAt: expired ? 0 : Date.now() + 12 * 3600_000,
      });
      refreshAccessTokenMock.mockResolvedValue({
        access_token: 'refreshed',
        refresh_token: 'r3',
        expires_in: 3600,
      });

      await vi.advanceTimersByTimeAsync(4 * 3600_000);

      await expect(store.getToken()).resolves.toBe(expired ? 'refreshed' : 'other-process');
      expect(refreshAccessTokenMock).toHaveBeenCalledTimes(expired ? 1 : 0);
      if (expired) {
        expect(refreshAccessTokenMock).toHaveBeenCalledWith(
          expect.objectContaining({ refreshToken: 'r2' }),
        );
      }
      expect(clearTokenMock).not.toHaveBeenCalled();
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps the existing token when a background refresh fails transiently', async () => {
    vi.useFakeTimers();
    try {
      loadTokenMock.mockReturnValue({
        accessToken: 'live',
        refreshToken: 'r1',
        // Far from expiry: the background refresh runs preemptively while the
        // token is still perfectly usable.
        expiresAt: Date.now() + 12 * 60 * 60 * 1000,
      });
      refreshAccessTokenMock.mockRejectedValue(new Error('Token refresh failed (503)'));
      const store = createTokenStore(CONFIG);

      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);

      // A transient failure must not wipe a still-valid token or force re-auth.
      expect(clearTokenMock).not.toHaveBeenCalled();
      await expect(store.getToken()).resolves.toBe('live');
      expect(startBrowserAuthMock).not.toHaveBeenCalled();
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispose stops the background refresh timer', async () => {
    vi.useFakeTimers();
    try {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: Date.now() + 12 * 60 * 60 * 1000,
      });
      refreshAccessTokenMock.mockResolvedValue({
        access_token: 'new',
        refresh_token: 'r2',
        expires_in: 3600,
      });
      const store = createTokenStore(CONFIG);
      store.dispose();

      await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000);

      expect(refreshAccessTokenMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('read-only mode', () => {
    const READ_ONLY = { ...CONFIG, readOnly: true };

    it('signs in with read and write by default', async () => {
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      const store = createTokenStore(CONFIG);

      await store.getToken().catch(() => {});
      expect(startBrowserAuthMock).toHaveBeenCalledWith(
        expect.objectContaining({ scope: RW_SCOPE }),
      );
      expect(resolveTokenPathMock).toHaveBeenCalledWith(CONFIG.subdomain, {
        readOnly: false,
        impersonate: false,
      });
    });

    it('signs in with read scopes only, kept in its own token file', async () => {
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      const store = createTokenStore(READ_ONLY);

      await store.getToken().catch(() => {});
      expect(startBrowserAuthMock).toHaveBeenCalledWith(
        expect.objectContaining({ scope: RO_SCOPE }),
      );
      expect(resolveTokenPathMock).toHaveBeenCalledWith(CONFIG.subdomain, {
        readOnly: true,
        impersonate: false,
      });
    });

    it('persists the scope Zendesk granted alongside the token', async () => {
      const { started, resolveToken } = deferredStarted();
      startBrowserAuthMock.mockResolvedValue(started);
      const store = createTokenStore(READ_ONLY);

      await expect(store.getToken()).rejects.toThrow('authentication required');
      resolveToken({ access_token: 'ro-token', refresh_token: 'r1', scope: 'read' });
      await flush();

      await expect(store.getToken()).resolves.toBe('ro-token');
      expect(saveTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ accessToken: 'ro-token', scope: 'read' }),
        expect.anything(),
      );
    });

    it('reuses a disk token whose recorded scope is read-only', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'ro-disk',
        scope: 'read',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
      const store = createTokenStore(READ_ONLY);

      await expect(store.getToken()).resolves.toBe('ro-disk');
      expect(startBrowserAuthMock).not.toHaveBeenCalled();
    });

    it('ignores a disk token that is not provably read-only and signs in afresh', async () => {
      // A token written before scopes were recorded (or a read-write file reached
      // through ZENDESK_TOKEN_FILE) must never back a read-only server, not even
      // through a silent refresh of its refresh token.
      loadTokenMock.mockReturnValue({
        accessToken: 'legacy',
        refreshToken: 'r1',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const store = createTokenStore(READ_ONLY, logger as never);

      await expect(store.getToken()).rejects.toThrow('authentication required');
      expect(refreshAccessTokenMock).not.toHaveBeenCalled();
      expect(startBrowserAuthMock).toHaveBeenCalledWith(
        expect.objectContaining({ scope: RO_SCOPE }),
      );
      expect(logger.warn).toHaveBeenCalledWith('oauth_token_scope_rejected');
    });

    // Tokens signed in before the side-conversations scope was requested hold only
    // `read` / `read write`. They must keep serving everything else without a
    // forced sign-in, so a running session survives the upgrade; `login`
    // re-authorizes when the missing scope matters.
    it.each([
      ['read-only', READ_ONLY, 'read'],
      ['read-write', CONFIG, 'read write'],
    ])(
      'keeps serving a %s disk token granted before the side-conversations scope',
      async (_mode, config, scope) => {
        loadTokenMock.mockReturnValue({
          accessToken: 'pre-upgrade',
          refreshToken: 'r1',
          expiresAt: Date.now() + 60 * 60 * 1000,
          scope,
        });
        const store = createTokenStore(config);

        await expect(store.getToken()).resolves.toBe('pre-upgrade');
        expect(startBrowserAuthMock).not.toHaveBeenCalled();
        expect(clearTokenMock).not.toHaveBeenCalled();
      },
    );

    it('keeps refreshing a read-only token granted before the side-conversations scope', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: Date.now() - 1000,
        scope: 'read',
      });
      refreshAccessTokenMock.mockResolvedValue({
        access_token: 'refreshed',
        refresh_token: 'r2',
        expires_in: 3600,
      });
      const store = createTokenStore(READ_ONLY);

      await expect(store.getToken()).resolves.toBe('refreshed');
      expect(startBrowserAuthMock).not.toHaveBeenCalled();
      expect(saveTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ accessToken: 'refreshed', scope: 'read' }),
        expect.anything(),
      );
    });

    it('still reuses a scope-less disk token outside read-only mode', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'legacy',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
      const store = createTokenStore(CONFIG);

      await expect(store.getToken()).resolves.toBe('legacy');
    });

    it('refuses to cache a token granted with a broader scope than read', async () => {
      const { started, resolveToken } = deferredStarted();
      startBrowserAuthMock.mockResolvedValue(started);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const store = createTokenStore(READ_ONLY, logger as never);

      await expect(store.getToken()).rejects.toThrow('authentication required');
      resolveToken({ access_token: 'rw-token', refresh_token: 'r1', scope: 'read write' });
      await flush();

      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      await expect(store.getToken()).rejects.toThrow('authentication required');
      expect(saveTokenMock).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('oauth_scope_too_broad', { scope: 'read write' });
    });

    it('takes a code exchange that omits scope as granting the requested one (RFC 6749 s5.1)', async () => {
      const { started, resolveToken } = deferredStarted();
      startBrowserAuthMock.mockResolvedValue(started);
      const store = createTokenStore(READ_ONLY);

      await expect(store.getToken()).rejects.toThrow('authentication required');
      resolveToken({ access_token: 'ro-token', refresh_token: 'r1' });
      await flush();

      await expect(store.getToken()).resolves.toBe('ro-token');
      expect(saveTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ accessToken: 'ro-token', scope: RO_SCOPE }),
        expect.anything(),
      );
    });

    it('records the requested read write scope when a default sign-in omits it', async () => {
      const { started, resolveToken } = deferredStarted();
      startBrowserAuthMock.mockResolvedValue(started);
      const store = createTokenStore(CONFIG);

      await expect(store.getToken()).rejects.toThrow('authentication required');
      resolveToken({ access_token: 'rw-token' });
      await flush();

      expect(saveTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ accessToken: 'rw-token', scope: RW_SCOPE }),
        expect.anything(),
      );
    });

    it('drops a refresh that comes back broader than read and signs in afresh', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: Date.now() - 1000,
        scope: 'read',
      });
      refreshAccessTokenMock.mockResolvedValue({
        access_token: 'rw',
        refresh_token: 'r2',
        expires_in: 3600,
        scope: 'read write',
      });
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const store = createTokenStore(READ_ONLY, logger as never);

      await expect(store.getToken()).rejects.toThrow('authentication required');
      expect(logger.warn).toHaveBeenCalledWith('oauth_token_refresh_failed', {
        error: 'Refreshed token scope is broader than read: read write',
      });
      expect(saveTokenMock).not.toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ accessToken: 'rw' }),
        expect.anything(),
      );
      expect(clearTokenMock).toHaveBeenCalled();
    });

    it('invalidate keeps the recorded scope, so the record still backs a read-only server', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'ro',
        refreshToken: 'r1',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scope: 'read',
      });
      const store = createTokenStore(READ_ONLY);

      store.invalidate();

      expect(saveTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        { accessToken: 'ro', refreshToken: 'r1', expiresAt: 0, scope: 'read' },
        expect.anything(),
      );
    });

    it('treats a malformed scope on disk as not read-only instead of crashing', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'odd',
        scope: ['read'],
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
      startBrowserAuthMock.mockResolvedValue(deferredStarted().started);

      const store = createTokenStore(READ_ONLY);

      await expect(store.getToken()).rejects.toThrow('authentication required');
    });

    it('keeps the recorded scope across a refresh that does not restate it', async () => {
      loadTokenMock.mockReturnValue({
        accessToken: 'old',
        refreshToken: 'r1',
        expiresAt: Date.now() - 1000,
        scope: 'read',
      });
      refreshAccessTokenMock.mockResolvedValue({
        access_token: 'new',
        refresh_token: 'r2',
        expires_in: 3600,
      });
      const store = createTokenStore(READ_ONLY);

      await expect(store.getToken()).resolves.toBe('new');
      expect(saveTokenMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ accessToken: 'new', refreshToken: 'r2', scope: 'read' }),
        expect.anything(),
      );
    });
  });
});
