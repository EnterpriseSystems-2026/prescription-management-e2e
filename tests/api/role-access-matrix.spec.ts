import { expect, test } from '@playwright/test';
import {
  createIsolatedApiContext,
  expectProblemDetails,
  logoutStaff,
  selectWorkspace,
  signInStaff,
} from '../../src/support/api-client';
import { getAuthTestConfig, getTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();
const env = getTestConfig();

test.describe('KAN-50 · Four-role workspace selection and access matrix', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-50 access matrix tests.',
  );

  test('denies no-grant staff, duplicate grants, self-elevation, unmapped fields, and invalid context versions', async () => {
    const noGrantCtx = await createIsolatedApiContext();
    try {
      const noGrant = await signInStaff(noGrantCtx, auth.noGrantUser, auth.password!);
      const denied = await noGrantCtx.put('/api/v1/session/workspace', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': noGrant.csrfToken,
          'X-Context-Version': String(noGrant.contextVersion),
        },
        data: { grantIds: ['C4'] },
      });
      await expectProblemDetails(denied, 403, { expectedCode: 'accessDenied' });
      expect(denied.headers()['set-cookie']).toBeUndefined();
      await logoutStaff(noGrantCtx, noGrant);
    } finally {
      await noGrantCtx.dispose();
    }

    const counterCtx = await createIsolatedApiContext();
    try {
      const session = await signInStaff(counterCtx, 'S004', auth.password!);
      const baseHeaders = {
        Origin: env.apiOrigin,
        'X-CSRF-Token': session.csrfToken,
        'X-Context-Version': String(session.contextVersion),
      };

      // Duplicate grant IDs -> 422 invalidInput
      const dup = await counterCtx.put('/api/v1/session/workspace', {
        headers: baseHeaders,
        data: { grantIds: ['C4', 'C4'] },
      });
      await expectProblemDetails(dup, 422, { expectedCode: 'invalidInput' });

      // Attempting to select Administrator ORG grant -> 403 accessDenied (no self-elevation)
      const elevate = await counterCtx.put('/api/v1/session/workspace', {
        headers: baseHeaders,
        data: { grantIds: ['ORG'] },
      });
      await expectProblemDetails(elevate, 403, { expectedCode: 'accessDenied' });

      // Extra unmapped property -> 400 invalidRequest
      const extra = await counterCtx.put('/api/v1/session/workspace', {
        headers: baseHeaders,
        data: { grantIds: ['C4'], role: 'administrator' },
      });
      await expectProblemDetails(extra, 400, { expectedCode: 'invalidRequest' });

      // Zero context version -> 400 invalidRequest
      const badVersion = await counterCtx.put('/api/v1/session/workspace', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': session.csrfToken,
          'X-Context-Version': '0',
        },
        data: { grantIds: ['C4'] },
      });
      await expectProblemDetails(badVersion, 400, { expectedCode: 'invalidRequest' });

      await logoutStaff(counterCtx, session);
    } finally {
      await counterCtx.dispose();
    }
  });

  test('Counter (S004 at B) reads Store B availability, but is denied Store A availability and Store B batch inventory', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S004', auth.password!);
      const active = await selectWorkspace(ctx, signedIn, ['C4']);

      const storeBAvail = await ctx.get('/api/v1/stores/B/availability?medicineId=M101', {
        headers: { 'X-Context-Version': String(active.contextVersion) },
      });
      expect(storeBAvail.status()).toBe(200);
      const summary = (await storeBAvail.json()) as { storeId: string; medicineId: string; usableUnits: number };
      expect(summary.storeId).toBe('B');
      expect(summary.medicineId).toBe('M101');
      expect(summary.usableUnits).toBe(24);

      // Wrong store -> 403 accessDenied
      const storeAAvail = await ctx.get('/api/v1/stores/A/availability?medicineId=M101', {
        headers: { 'X-Context-Version': String(active.contextVersion) },
      });
      await expectProblemDetails(storeAAvail, 403, { expectedCode: 'accessDenied' });

      // Counter cannot read batch inventory -> 403 accessDenied
      const storeBInv = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(active.contextVersion) },
      });
      await expectProblemDetails(storeBInv, 403, { expectedCode: 'accessDenied' });

      await logoutStaff(ctx, active);
    } finally {
      await ctx.dispose();
    }
  });

  test('Inventory (S011 at A & B) enforces single-store scope, rejects stale X-Context-Version (409), rotates cookie on switch, and denies Counter writes', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S011', auth.password!);

      // Inventory cannot combine multiple stores at once
      const multiStore = await ctx.put('/api/v1/session/workspace', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': signedIn.csrfToken,
          'X-Context-Version': String(signedIn.contextVersion),
        },
        data: { grantIds: ['IA', 'IB'] },
      });
      await expectProblemDetails(multiStore, 403, { expectedCode: 'accessDenied' });

      // Select Store A (version 2)
      const storeA = await selectWorkspace(ctx, signedIn, ['IA']);
      const invA = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(storeA.contextVersion) },
      });
      expect(invA.status()).toBe(200);
      const invABody = (await invA.json()) as { physicalUnits: number; summary: { storeId: string } };
      expect(invABody.summary.storeId).toBe('A');
      expect(invABody.physicalUnits).toBe(10);

      // Denied Store B inventory while scoped to Store A
      const invBDenied = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(storeA.contextVersion) },
      });
      await expectProblemDetails(invBDenied, 403, { expectedCode: 'accessDenied' });

      // Denied Counter prescription creation
      const counterWrite = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': storeA.csrfToken,
          'X-Context-Version': String(storeA.contextVersion),
        },
        data: { customerId: 'C001', name: 'Synthetic Customer', birthDate: '1985-04-12' },
      });
      await expectProblemDetails(counterWrite, 403, { expectedCode: 'accessDenied' });

      // Switch to Store B (version 3) -> rotates cookie
      const storeB = await selectWorkspace(ctx, storeA, ['IB']);
      expect(storeB.sessionCookie).not.toBe(storeA.sessionCookie);

      // Replaying pre-switch cookie from another tab fails with 401
      const staleCookieTab = await createIsolatedApiContext();
      try {
        const replay = await staleCookieTab.get('/api/v1/session', {
          headers: { Cookie: storeA.sessionCookie },
        });
        await expectProblemDetails(replay, 401, { expectedCode: 'unauthenticated' });
      } finally {
        await staleCookieTab.dispose();
      }

      // Stale X-Context-Version (2 instead of 3) -> 409 staleContext
      const staleRead = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(storeA.contextVersion) },
      });
      await expectProblemDetails(staleRead, 409, { expectedCode: 'staleContext' });

      const staleSwitch = await ctx.put('/api/v1/session/workspace', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': storeB.csrfToken,
          'X-Context-Version': String(storeA.contextVersion),
        },
        data: { grantIds: ['IA'] },
      });
      await expectProblemDetails(staleSwitch, 409, { expectedCode: 'staleContext' });

      // Current version (3) allows Store B and denies Store A
      const invB = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(storeB.contextVersion) },
      });
      expect(invB.status()).toBe(200);
      const invBBody = (await invB.json()) as { physicalUnits: number; summary: { storeId: string } };
      expect(invBBody.summary.storeId).toBe('B');
      expect(invBBody.physicalUnits).toBe(24);

      const invADenied = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(storeB.contextVersion) },
      });
      await expectProblemDetails(invADenied, 403, { expectedCode: 'accessDenied' });

      await logoutStaff(ctx, storeB);
    } finally {
      await ctx.dispose();
    }
  });

  test('Manager (S006 at A & B) supports single-store and multi-store scope while remaining denied Counter routes', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S006', auth.password!);

      // Single-store Manager A
      const mgrA = await selectWorkspace(ctx, signedIn, ['MA']);
      const invA = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(mgrA.contextVersion) },
      });
      expect(invA.status()).toBe(200);

      const invBDenied = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(mgrA.contextVersion) },
      });
      await expectProblemDetails(invBDenied, 403, { expectedCode: 'accessDenied' });

      // Multi-store Manager A + B
      const mgrAB = await selectWorkspace(ctx, mgrA, ['MA', 'MB']);
      const invA2 = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(mgrAB.contextVersion) },
      });
      const invB2 = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(mgrAB.contextVersion) },
      });
      expect(invA2.status()).toBe(200);
      expect(invB2.status()).toBe(200);

      // Manager cannot create Counter prescriptions
      const counterWrite = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': mgrAB.csrfToken,
          'X-Context-Version': String(mgrAB.contextVersion),
        },
        data: { customerId: 'C001', name: 'Synthetic Customer', birthDate: '1985-04-12' },
      });
      await expectProblemDetails(counterWrite, 403, { expectedCode: 'accessDenied' });

      await logoutStaff(ctx, mgrAB);
    } finally {
      await ctx.dispose();
    }
  });

  test('Administrator (S009 ORG) reads inventory across A and B, but is denied Counter prescriptions and customer profiles', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S009', auth.password!);
      const admin = await selectWorkspace(ctx, signedIn, ['ORG']);

      const invA = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(admin.contextVersion) },
      });
      const invB = await ctx.get('/api/v1/stores/B/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(admin.contextVersion) },
      });
      expect(invA.status()).toBe(200);
      expect(invB.status()).toBe(200);

      // Administrator cannot access clinical customer profile or open Counter prescriptions
      const customerRead = await ctx.get('/api/v1/customers/C001', {
        headers: {
          'X-Context-Version': String(admin.contextVersion),
          'X-Request-Id': 'R-NONEXISTENT',
        },
      });
      await expectProblemDetails(customerRead, 403, { expectedCode: 'accessDenied' });

      const counterWrite = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': admin.csrfToken,
          'X-Context-Version': String(admin.contextVersion),
        },
        data: { customerId: 'C001', name: 'Synthetic Customer', birthDate: '1985-04-12' },
      });
      await expectProblemDetails(counterWrite, 403, { expectedCode: 'accessDenied' });

      await logoutStaff(ctx, admin);
    } finally {
      await ctx.dispose();
    }
  });

  test('Multi-role staff (S001) cannot mix roles in one workspace and transitions permissions cleanly when switching roles', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S001', auth.password!);

      // Mixed Counter + Inventory -> 403 accessDenied
      const mixed1 = await ctx.put('/api/v1/session/workspace', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': signedIn.csrfToken,
          'X-Context-Version': String(signedIn.contextVersion),
        },
        data: { grantIds: ['A1', 'A2'] },
      });
      await expectProblemDetails(mixed1, 403, { expectedCode: 'accessDenied' });

      // Mixed Counter + Admin -> 403 accessDenied
      const mixed2 = await ctx.put('/api/v1/session/workspace', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': signedIn.csrfToken,
          'X-Context-Version': String(signedIn.contextVersion),
        },
        data: { grantIds: ['A1', 'G1'] },
      });
      await expectProblemDetails(mixed2, 403, { expectedCode: 'accessDenied' });

      // Counter@A -> inventory denied
      const counterA = await selectWorkspace(ctx, signedIn, ['A1']);
      const invDenied = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(counterA.contextVersion) },
      });
      await expectProblemDetails(invDenied, 403, { expectedCode: 'accessDenied' });

      // Switch to Inventory@A -> inventory allowed
      const invA = await selectWorkspace(ctx, counterA, ['A2']);
      const invAllowed = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', {
        headers: { 'X-Context-Version': String(invA.contextVersion) },
      });
      expect(invAllowed.status()).toBe(200);

      await logoutStaff(ctx, invA);
    } finally {
      await ctx.dispose();
    }
  });
});
