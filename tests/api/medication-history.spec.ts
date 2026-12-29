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

interface HistoryEntry {
  source: string;
  reference: string;
  medicineName: string;
  takenOn: string | null;
}

interface MedicationHistoryResponse {
  reviewedAt: string | null;
  status: string;
  entries: HistoryEntry[];
}

test.describe('KAN-62 · Medication history cross-store visibility, sorting, and isolation', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-62 history tests.',
  );

  test('returns cross-store recorded history sorted newest-first (nulls last) and isolates same-name / reviewedEmpty / unknown customers', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S015', auth.password!);
      const counter = await selectWorkspace(ctx, signedIn, ['C15']);

      // 1. Match C001 at Store A -> should include Store B completed supply + prior records sorted DESC, null last
      const matchC001 = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: { customerId: 'C001', name: 'Amara Perera', birthDate: '1985-04-12' },
      });
      expect(matchC001.status()).toBe(201);
      const c001Draft = (await matchC001.json()) as { requestId: string };

      const c001HistRes = await ctx.get('/api/v1/customers/C001/medication-history', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': c001Draft.requestId,
        },
      });
      expect(c001HistRes.status()).toBe(200);
      const c001Hist = (await c001HistRes.json()) as MedicationHistoryResponse;
      expect(c001Hist.status).toBe('recorded');
      expect(c001Hist.reviewedAt).not.toBeNull();
      expect(c001Hist.entries).toEqual([
        {
          source: 'completed',
          reference: 'ITEM_B1',
          medicineName: 'Synthetic Medicine 101 (Store B)',
          takenOn: '2026-11-20',
        },
        {
          source: 'prior',
          reference: 'PM1',
          medicineName: 'Prior Aspirin',
          takenOn: '2026-10-15',
        },
        {
          source: 'prior',
          reference: 'PM2',
          medicineName: 'Prior Undated Med',
          takenOn: null,
        },
      ]);

      // 2. Match same-name C002 (unreviewed, 0 rows) -> status "unknown", zero leakage of C001's history
      const matchC002 = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: { customerId: 'C002', name: 'Amara Perera', birthDate: '1992-11-03' },
      });
      expect(matchC002.status()).toBe(201);
      const c002Draft = (await matchC002.json()) as { requestId: string };

      const c002HistRes = await ctx.get('/api/v1/customers/C002/medication-history', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': c002Draft.requestId,
        },
      });
      expect(c002HistRes.status()).toBe(200);
      const c002Hist = (await c002HistRes.json()) as MedicationHistoryResponse;
      expect(c002Hist.status).toBe('unknown');
      expect(c002Hist.reviewedAt).toBeNull();
      expect(c002Hist.entries).toEqual([]);

      // Cannot read C001's history using C002's request ID
      const crossRead = await ctx.get('/api/v1/customers/C001/medication-history', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': c002Draft.requestId,
        },
      });
      await expectProblemDetails(crossRead, 404, { expectedCode: 'notFound' });

      // 3. Match C004 (reviewed, 0 rows) -> status "reviewedEmpty"
      const matchC004 = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: { customerId: 'C004', name: 'Reviewed Empty Customer', birthDate: '1990-07-15' },
      });
      expect(matchC004.status()).toBe(201);
      const c004Draft = (await matchC004.json()) as { requestId: string };

      const c004HistRes = await ctx.get('/api/v1/customers/C004/medication-history', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': c004Draft.requestId,
        },
      });
      expect(c004HistRes.status()).toBe(200);
      const c004Hist = (await c004HistRes.json()) as MedicationHistoryResponse;
      expect(c004Hist.status).toBe('reviewedEmpty');
      expect(c004Hist.reviewedAt).not.toBeNull();
      expect(c004Hist.entries).toEqual([]);

      await logoutStaff(ctx, counter);
    } finally {
      await ctx.dispose();
    }
  });

  test('invalidates medication-history access after workspace switch', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S001', auth.password!);
      const counterA = await selectWorkspace(ctx, signedIn, ['A1']);

      const matchRes = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counterA.csrfToken,
          'X-Context-Version': String(counterA.contextVersion),
        },
        data: { customerId: 'C001', name: 'Amara Perera', birthDate: '1985-04-12' },
      });
      expect(matchRes.status()).toBe(201);
      const draft = (await matchRes.json()) as { requestId: string };

      // Switch workspace from Counter@A to Inventory@A -> prior encounter binding is invalidated
      const invA = await selectWorkspace(ctx, counterA, ['A2']);
      const afterSwitch = await ctx.get('/api/v1/customers/C001/medication-history', {
        headers: {
          'X-Context-Version': String(invA.contextVersion),
          'X-Request-Id': draft.requestId,
        },
      });
      await expectProblemDetails(afterSwitch, 403, { expectedCode: 'accessDenied' });

      await logoutStaff(ctx, invA);
    } finally {
      await ctx.dispose();
    }
  });
});
