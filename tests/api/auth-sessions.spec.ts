import { expect, test } from '@playwright/test';
import {
  createIsolatedApiContext,
  expectProblemDetails,
  fetchCsrfToken,
  findSetCookie,
} from '../../src/support/api-client';
import { getAuthTestConfig, getTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();
const env = getTestConfig();

test.describe('KAN-46 · Staff authentication and session lifecycle', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-46 authenticated tests.',
  );

  test('rejects missing CSRF token and untrusted Origin with 403 accessDenied', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      // Missing CSRF token
      const missingCsrf = await ctx.post('/api/v1/session', {
        headers: { Origin: env.apiOrigin },
        data: { username: auth.validUser, password: auth.password },
      });
      await expectProblemDetails(missingCsrf, 403, {
        expectedCode: 'accessDenied',
        excludeSecret: auth.password,
      });

      // Valid CSRF token but untrusted Origin
      const { token } = await fetchCsrfToken(ctx);
      const wrongOrigin = await ctx.post('/api/v1/session', {
        headers: {
          Origin: 'https://untrusted.example.invalid',
          'X-CSRF-Token': token,
        },
        data: { username: auth.validUser, password: auth.password },
      });
      await expectProblemDetails(wrongOrigin, 403, {
        expectedCode: 'accessDenied',
        excludeSecret: auth.password,
      });
    } finally {
      await ctx.dispose();
    }
  });

  test('rejects blank username (422 invalidInput) and unmapped JSON fields (400 invalidRequest)', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const { token } = await fetchCsrfToken(ctx);
      const headers = { Origin: env.apiOrigin, 'X-CSRF-Token': token };

      const blankUser = await ctx.post('/api/v1/session', {
        headers,
        data: { username: '   ', password: auth.password },
      });
      await expectProblemDetails(blankUser, 422, {
        expectedCode: 'invalidInput',
        excludeSecret: auth.password,
      });

      const extraField = await ctx.post('/api/v1/session', {
        headers,
        data: { username: auth.validUser, password: auth.password, role: 'manager' },
      });
      await expectProblemDetails(extraField, 400, {
        expectedCode: 'invalidRequest',
        excludeSecret: auth.password,
      });
    } finally {
      await ctx.dispose();
    }
  });

  test('returns uniform 401 unauthenticated for unknown, disabled, unmapped, and wrong-password attempts', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const { token } = await fetchCsrfToken(ctx);
      const headers = { Origin: env.apiOrigin, 'X-CSRF-Token': token };

      const cases = [
        { username: `UNKNOWN_${Date.now()}`, password: auth.password! },
        { username: auth.disabledUser, password: auth.password! },
        { username: auth.unmappedUser, password: auth.password! },
        { username: auth.validUser.toLowerCase(), password: `wrong-${Date.now()}` },
      ];

      for (const creds of cases) {
        const res = await ctx.post('/api/v1/session', { headers, data: creds });
        await expectProblemDetails(res, 401, {
          expectedCode: 'unauthenticated',
          excludeSecret: creds.password,
        });
      }
    } finally {
      await ctx.dispose();
    }
  });

  test('throttles repeated failures for the same username with 429 rateLimited and Retry-After', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const { token } = await fetchCsrfToken(ctx);
      const headers = { Origin: env.apiOrigin, 'X-CSRF-Token': token };
      const targetUser = `THROTTLE_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;

      for (let attempt = 1; attempt <= 5; attempt++) {
        const failed = await ctx.post('/api/v1/session', {
          headers,
          data: { username: targetUser, password: auth.password },
        });
        await expectProblemDetails(failed, 401, {
          expectedCode: 'unauthenticated',
          excludeSecret: auth.password,
        });
      }

      const throttled = await ctx.post('/api/v1/session', {
        headers,
        data: { username: targetUser, password: auth.password },
      });
      await expectProblemDetails(throttled, 429, {
        expectedCode: 'rateLimited',
        excludeSecret: auth.password,
      });

      const retryAfter = Number(throttled.headers()['retry-after']);
      expect(Number.isFinite(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(60);
    } finally {
      await ctx.dispose();
    }
  });

  test('signs in valid staff, sets hardened __Host-pms cookie, enforces CSRF refresh, and denies pre-selection business access', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const preLoginCsrf = await fetchCsrfToken(ctx);
      const loginRes = await ctx.post('/api/v1/session', {
        headers: { Origin: env.apiOrigin, 'X-CSRF-Token': preLoginCsrf.token },
        data: { username: auth.validUser.toLowerCase(), password: auth.password },
      });

      expect(loginRes.status()).toBe(200);
      expect(loginRes.headers()['cache-control']?.toLowerCase()).toContain('no-store');

      const sessionCookie = findSetCookie(loginRes, '__Host-pms');
      expect(sessionCookie).toBeDefined();
      const lowerCookie = sessionCookie!.split(';').slice(1).map(part => part.trim().toLowerCase());
      expect(lowerCookie).toContain('secure');
      expect(lowerCookie).toContain('httponly');
      expect(lowerCookie).toContain('samesite=lax');
      expect(lowerCookie).toContain('path=/');
      expect(lowerCookie.some(part => part.startsWith('domain='))).toBe(false);

      const session = (await loginRes.json()) as {
        staffId: string;
        active: unknown[];
        grants: unknown[];
        contextVersion: number;
      };
      expect(session.staffId).toBe(auth.validUser);
      expect(session.active).toEqual([]);
      expect(session.grants.length).toBeGreaterThan(0);
      expect(session.contextVersion).toBe(1);

      // BrowserBinding: pre-login CSRF token must be rejected after session cookie changes
      const staleCsrfLogout = await ctx.post('/api/v1/session/logout', {
        headers: { Origin: env.apiOrigin, 'X-CSRF-Token': preLoginCsrf.token },
      });
      await expectProblemDetails(staleCsrfLogout, 403, { expectedCode: 'accessDenied' });

      // Pre-selection denial: business route must deny access before workspace selection
      const preSelectStock = await ctx.get('/api/v1/stores/A/availability?medicineId=M101', {
        headers: { 'X-Context-Version': String(session.contextVersion) },
      });
      await expectProblemDetails(preSelectStock, 403);

      // GET /api/v1/session returns live session metadata
      const readRes = await ctx.get('/api/v1/session');
      expect(readRes.status()).toBe(200);

      // Refresh CSRF and log out cleanly
      const postLoginCsrf = await fetchCsrfToken(ctx);
      const logoutRes = await ctx.post('/api/v1/session/logout', {
        headers: { Origin: env.apiOrigin, 'X-CSRF-Token': postLoginCsrf.token },
      });
      expect(logoutRes.status()).toBe(204);

      // Replaying the revoked cookie from a separate tab/context must return 401
      const replayCtx = await createIsolatedApiContext();
      try {
        const cookiePair = sessionCookie!.split(';')[0];
        const replayRes = await replayCtx.get('/api/v1/session', {
          headers: { Cookie: cookiePair },
        });
        await expectProblemDetails(replayRes, 401, { expectedCode: 'unauthenticated' });
      } finally {
        await replayCtx.dispose();
      }
    } finally {
      await ctx.dispose();
    }
  });

  test('signs in no-grant staff with empty grants and invalidates prior cookie on session replacement', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const csrf1 = await fetchCsrfToken(ctx);
      const firstLogin = await ctx.post('/api/v1/session', {
        headers: { Origin: env.apiOrigin, 'X-CSRF-Token': csrf1.token },
        data: { username: auth.noGrantUser, password: auth.password },
      });
      expect(firstLogin.status()).toBe(200);

      const firstBody = (await firstLogin.json()) as { staffId: string; grants: unknown[]; active: unknown[] };
      expect(firstBody.staffId).toBe(auth.noGrantUser);
      expect(firstBody.grants).toEqual([]);
      expect(firstBody.active).toEqual([]);

      const firstCookie = findSetCookie(firstLogin, '__Host-pms');
      expect(firstCookie).toBeDefined();

      // Re-authenticate in the same context -> replaces and revokes previous session cookie
      const csrf2 = await fetchCsrfToken(ctx);
      const secondLogin = await ctx.post('/api/v1/session', {
        headers: { Origin: env.apiOrigin, 'X-CSRF-Token': csrf2.token },
        data: { username: auth.noGrantUser, password: auth.password },
      });
      expect(secondLogin.status()).toBe(200);

      const secondCookie = findSetCookie(secondLogin, '__Host-pms');
      expect(secondCookie).toBeDefined();
      expect(secondCookie!.split(';')[0] === firstCookie!.split(';')[0]).toBe(false);

      // Replaying the replaced cookie from another tab/context must fail with 401
      const staleTab = await createIsolatedApiContext();
      try {
        const replay = await staleTab.get('/api/v1/session', {
          headers: { Cookie: firstCookie!.split(';')[0] },
        });
        await expectProblemDetails(replay, 401, { expectedCode: 'unauthenticated' });
      } finally {
        await staleTab.dispose();
      }

      // Clean up active session
      const csrf3 = await fetchCsrfToken(ctx);
      const logout = await ctx.post('/api/v1/session/logout', {
        headers: { Origin: env.apiOrigin, 'X-CSRF-Token': csrf3.token },
      });
      expect(logout.status()).toBe(204);
    } finally {
      await ctx.dispose();
    }
  });
});
