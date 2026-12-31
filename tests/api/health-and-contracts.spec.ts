import { expect, test } from '@playwright/test';
import { createIsolatedApiContext, expectProblemDetails } from '../../src/support/api-client';
import { getTestConfig } from '../../src/support/env';

test.describe('API host readiness and HTTP contracts (KAN-86 / KAN-37)', () => {
  test('GET /health/ready returns 200 with ready payload, no-store cache control, and no Server header', async ({ request }) => {
    const response = await request.get('/health/ready');

    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']?.toLowerCase()).toContain('no-store');
    expect(response.headers()['server']).toBeUndefined();

    const body = await response.json();
    expect(body).toEqual({ status: 'ready' });
  });

  test('POST /health/ready returns 405 ProblemDetails with correlationId', async ({ request }) => {
    const response = await request.post('/health/ready');
    await expectProblemDetails(response, 405);
  });

  test('GET /missing returns 404 ProblemDetails with correlationId', async ({ request }) => {
    const response = await request.get('/missing');
    await expectProblemDetails(response, 404);
  });

  test('GET /openapi/v1.json exposes the Development OpenAPI document with implemented routes', async ({ request }) => {
    const response = await request.get('/openapi/v1.json');

    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']?.toLowerCase()).toContain('application/json');

    const doc = (await response.json()) as {
      openapi?: string;
      paths?: Record<string, unknown>;
    };

    expect(doc.openapi).toMatch(/^3\./);
    expect(doc.paths).toBeDefined();
    expect(doc.paths?.['/health/ready']).toBeDefined();
    expect(doc.paths?.['/api/v1/session']).toBeDefined();
    expect(doc.paths?.['/api/v1/session/csrf']).toBeDefined();
  });
});

test.describe('Anonymous access boundaries and session/CSRF guards (KAN-43 / KAN-47 / KAN-51 / KAN-55 / KAN-59)', () => {
  test('GET /api/v1/session/csrf issues an antiforgery token and HttpOnly cookie with no-store', async ({ request }) => {
    const response = await request.get('/api/v1/session/csrf');

    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']?.toLowerCase()).toContain('no-store');

    const setCookie = response.headersArray()
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value);
    expect(setCookie.length).toBeGreaterThan(0);
    expect(setCookie.some((c) => c.toLowerCase().includes('httponly'))).toBe(true);

    const body = (await response.json()) as Record<string, unknown>;
    const token = body.token ?? body.csrfToken;
    expect(typeof token).toBe('string');
    expect(String(token).trim().length).toBeGreaterThan(0);
  });

  test('GET /api/v1/session denies anonymous callers with 401 ProblemDetails', async ({ request }) => {
    const response = await request.get('/api/v1/session');
    await expectProblemDetails(response, 401);
  });

  test('PUT /api/v1/session/workspace denies anonymous callers without leaking state', async ({ request }) => {
    const { apiOrigin } = getTestConfig();
    const response = await request.put('/api/v1/session/workspace', {
      headers: {
        Origin: apiOrigin,
        'Content-Type': 'application/json',
      },
      data: { grantIds: ['G1'] },
    });

    expect([401, 403]).toContain(response.status());
    expect(response.headers()['cache-control']?.toLowerCase()).toContain('no-store');
  });

  const protectedGetRoutes = [
    { name: 'customer profile (KAN-51)', path: '/api/v1/customers/C001' },
    { name: 'medication history (KAN-59)', path: '/api/v1/customers/C001/medication-history' },
    { name: 'store availability (KAN-55)', path: '/api/v1/stores/A/availability?medicineId=M101' },
    { name: 'store inventory (KAN-55)', path: '/api/v1/stores/A/inventory?medicineId=M101' },
    { name: 'prescription status (KAN-63)', path: '/api/v1/prescriptions/R_NONEXISTENT' },
    { name: 'prescription report (KAN-79)', path: '/api/v1/reports/prescriptions' },
    { name: 'audit events (KAN-71)', path: '/api/v1/audit-events?start=2026-12-30T00:00:00Z&end=2026-12-31T23:59:59Z' },
  ];

  for (const route of protectedGetRoutes) {
    test(`GET ${route.path} [${route.name}] rejects missing X-Context-Version with 400 and anonymous callers with 401`, async ({ request }) => {
      const missingHeader = await request.get(route.path);
      await expectProblemDetails(missingHeader, 400);

      const anonymousWithContext = await request.get(route.path, {
        headers: { 'X-Context-Version': '1' },
      });
      await expectProblemDetails(anonymousWithContext, 401);
    });
  }

  test('Isolated API contexts do not share cookies or antiforgery tokens', async () => {
    const ctxA = await createIsolatedApiContext();
    const ctxB = await createIsolatedApiContext();

    try {
      const [resA, resB] = await Promise.all([
        ctxA.get('/api/v1/session/csrf'),
        ctxB.get('/api/v1/session/csrf'),
      ]);

      expect(resA.status()).toBe(200);
      expect(resB.status()).toBe(200);

      const bodyA = (await resA.json()) as Record<string, unknown>;
      const bodyB = (await resB.json()) as Record<string, unknown>;
      const tokenA = String(bodyA.token ?? bodyA.csrfToken ?? '');
      const tokenB = String(bodyB.token ?? bodyB.csrfToken ?? '');

      expect(tokenA.length).toBeGreaterThan(0);
      expect(tokenB.length).toBeGreaterThan(0);
      expect(tokenA === tokenB).toBe(false);

      // A token issued with A's antiforgery cookie cannot authorise a write in B.
      const crossed = await ctxB.post('/api/v1/session/logout', {
        headers: { Origin: getTestConfig().apiOrigin, 'X-CSRF-Token': tokenA },
      });
      await expectProblemDetails(crossed, 403, { expectedCode: 'accessDenied' });
      expect(crossed.headers()['www-authenticate']).toBeUndefined();
    } finally {
      await Promise.all([ctxA.dispose(), ctxB.dispose()]);
    }
  });
});
