import { expect, test } from '@playwright/test';
import {
  createIsolatedApiContext,
  expectProblemDetails,
  fetchCsrfToken,
  logoutStaff,
  selectWorkspace,
  signInStaff,
} from '../../src/support/api-client';
import { getAuthTestConfig, getTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();
const env = getTestConfig();

interface AuditEntry {
  eventId: string;
  atUtc: string;
  actorStaffId: string | null;
  role: string | null;
  storeIds: string[];
  action: string;
  outcome: string;
  reason: string;
  targetRef: string | null;
  correlationId: string;
}

interface AuditPage {
  page: number;
  pageSize: number;
  totalRows: number;
  events: AuditEntry[];
}

function isoUtc(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

test.describe.serial('KAN-74 · Protected audit review, role isolation, 31-day bounds, cursor paging, and redaction', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-74 audit review tests.',
  );

  test('denies non-administrator roles and write methods on /api/v1/audit-events', async () => {
    const start = isoUtc(-3600_000);
    const end = isoUtc(3600_000);
    const url = `/api/v1/audit-events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;

    const nonAdminCases = [
      { label: 'Counter (S021 at B)', user: 'S021', grant: ['C21'] },
      { label: 'Inventory (S005 at B)', user: 'S005', grant: ['I5'] },
    ];

    for (const c of nonAdminCases) {
      const ctx = await createIsolatedApiContext();
      try {
        const signedIn = await signInStaff(ctx, c.user, auth.password!);
        const active = await selectWorkspace(ctx, signedIn, c.grant);

        const denied = await ctx.get(url, {
          headers: { 'X-Context-Version': String(active.contextVersion) },
        });
        await expectProblemDetails(denied, 403, { expectedCode: 'accessDenied' });

        await logoutStaff(ctx, active);
      } finally {
        await ctx.dispose();
      }
    }

    // Audit endpoint is strictly read-only (POST/DELETE rejected by default-deny middleware with 403 accessDenied)
    const methodCtx = await createIsolatedApiContext();
    try {
      const csrf = await fetchCsrfToken(methodCtx);
      const writeHeaders = { Origin: env.apiOrigin, 'X-CSRF-Token': csrf.token };
      const postRes = await methodCtx.post('/api/v1/audit-events', { headers: writeHeaders });
      await expectProblemDetails(postRes, 403, { expectedCode: 'accessDenied' });
      const delRes = await methodCtx.delete('/api/v1/audit-events', { headers: writeHeaders });
      await expectProblemDetails(delRes, 403, { expectedCode: 'accessDenied' });
    } finally {
      await methodCtx.dispose();
    }
  });

  test('traces live sign-in and store denial, enforces 31-day boundary and X-Audit-Cursor paging, and omits secrets/targetRef', async () => {
    const counterCtx = await createIsolatedApiContext();
    const adminCtx = await createIsolatedApiContext();
    try {
      // 1. Trigger a real synthetic sign-in + cross-store denial by S021 (Counter@B -> Store A availability)
      const counterSignedIn = await signInStaff(counterCtx, 'S021', auth.password!);
      const counterB = await selectWorkspace(counterCtx, counterSignedIn, ['C21']);
      const deniedStoreA = await counterCtx.get('/api/v1/stores/A/availability?medicineId=M101', {
        headers: { 'X-Context-Version': String(counterB.contextVersion) },
      });
      const deniedProblem = await expectProblemDetails(deniedStoreA, 403, { expectedCode: 'accessDenied' });
      const denialCorrelationId = deniedProblem.correlationId!;
      await logoutStaff(counterCtx, counterB);

      // 2. Sign in as Administrator (S020 ORG20) and validate query bounds
      const adminSignedIn = await signInStaff(adminCtx, 'S020', auth.password!);
      const admin = await selectWorkspace(adminCtx, adminSignedIn, ['ORG20']);
      const headers = { 'X-Context-Version': String(admin.contextVersion) };

      // Window > 31 days (32 days) -> 400 invalidRequest
      const over31 = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(isoUtc(-32 * 86400_000))}&end=${encodeURIComponent(isoUtc(0))}`,
        { headers },
      );
      await expectProblemDetails(over31, 400, { expectedCode: 'invalidRequest' });

      // Reversed start > end -> 400 invalidRequest
      const reversed = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(isoUtc(3600_000))}&end=${encodeURIComponent(isoUtc(-3600_000))}`,
        { headers },
      );
      await expectProblemDetails(reversed, 400, { expectedCode: 'invalidRequest' });

      // Page 2 without X-Audit-Cursor -> 400 invalidRequest
      const start = isoUtc(-3600_000);
      const end = isoUtc(3600_000);
      const missingCursor = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&page=2&pageSize=2`,
        { headers },
      );
      await expectProblemDetails(missingCursor, 400, { expectedCode: 'invalidRequest' });

      // 3. Authorised page 1 (pageSize=2) emits X-Audit-Cursor and strictly omits targetRef / credentials
      const page1Res = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&page=1&pageSize=2`,
        { headers },
      );
      expect(page1Res.status()).toBe(200);
      expect(page1Res.headers()['cache-control']?.toLowerCase()).toContain('no-store');
      const cursor = page1Res.headers()['x-audit-cursor'];
      expect(cursor).toBeTruthy();

      const page1Raw = await page1Res.text();
      expect(page1Raw.includes(auth.password!), 'Password in audit response').toBe(false);
      expect(page1Raw).not.toContain('Penicillin');
      expect(page1Raw).not.toContain('Mild Asthma');

      const page1 = JSON.parse(page1Raw) as AuditPage;
      expect(page1.page).toBe(1);
      expect(page1.pageSize).toBe(2);
      expect(page1.totalRows).toBeGreaterThan(2);
      expect(page1.events).toHaveLength(2);
      for (const ev of page1.events) {
        expect(ev.targetRef).toBeNull();
      }

      // 4. Follow X-Audit-Cursor to page 2 -> disjoint events; tampered cursor rejected with 400
      const page2Res = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&page=2&pageSize=2`,
        { headers: { ...headers, 'X-Audit-Cursor': cursor! } },
      );
      expect(page2Res.status()).toBe(200);
      const page2 = (await page2Res.json()) as AuditPage;
      expect(page2.page).toBe(2);
      expect(page2.events.length).toBeGreaterThan(0);
      const page1Ids = new Set(page1.events.map((e) => e.eventId));
      for (const ev of page2.events) {
        expect(page1Ids.has(ev.eventId)).toBe(false);
        expect(ev.targetRef).toBeNull();
      }

      const tamperedCursor = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&page=2&pageSize=2`,
        { headers: { ...headers, 'X-Audit-Cursor': `${cursor!}tampered` } },
      );
      await expectProblemDetails(tamperedCursor, 400, { expectedCode: 'invalidRequest' });

      // 5. Trace the exact S021 cross-store denial by correlationId
      const traceRes = await adminCtx.get(
        `/api/v1/audit-events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&action=Availability&page=1&pageSize=100`,
        { headers },
      );
      expect(traceRes.status()).toBe(200);
      const tracePage = (await traceRes.json()) as AuditPage;
      const matched = tracePage.events.find((e) => e.correlationId === denialCorrelationId);
      expect(matched).toBeDefined();
      expect(matched!.actorStaffId).toBe('S021');
      expect(matched!.role).toBe('counter');
      expect(matched!.outcome).toBe('denied');
      expect(matched!.targetRef).toBeNull();

      await logoutStaff(adminCtx, admin);
    } finally {
      await Promise.all([counterCtx.dispose(), adminCtx.dispose()]);
    }
  });
});
