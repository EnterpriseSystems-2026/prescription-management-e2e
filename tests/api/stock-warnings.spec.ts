import { expect, test } from '@playwright/test';
import {
  counterWriteHeaders,
  createIsolatedApiContext,
  expectProblemDetails,
  fetchOpVersion,
  logoutStaff,
  openPrescription,
  selectWorkspace,
  signInStaff,
} from '../../src/support/api-client';
import { getAuthTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();
const C005 = { customerId: 'C005', name: 'Nadia Perera', birthDate: '1988-08-20' };

interface StockSummary {
  storeId: string;
  medicineId: string;
  usableUnits: number;
  availability: string;
  lowStock: boolean;
  warningText: string | null;
}

interface InventoryView {
  summary: StockSummary;
  physicalUnits: number;
}

test.describe('KAN-78 · Low-stock warning boundaries, live 10->9 transition, and store switching', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-78 stock warning tests.',
  );

  test('verifies text-readable warning boundaries (11/10/9/0), immediate 10->9 live update, and zero cross-store leakage on store switch', async () => {
    const invCtx = await createIsolatedApiContext();
    const counterCtx = await createIsolatedApiContext();
    try {
      // 1. Inventory S023 at Store A checks initial boundaries: M202 = 10 (no warning), M102 = 9 (warning), M103 = 0 expiredOnly (warning)
      const invSignedIn = await signInStaff(invCtx, 'S023', auth.password!);
      const invA = await selectWorkspace(invCtx, invSignedIn, ['I23A']);
      const invAHeaders = { 'X-Context-Version': String(invA.contextVersion) };

      const pre202 = (await (await invCtx.get('/api/v1/stores/A/inventory?medicineId=M202', { headers: invAHeaders })).json()) as InventoryView;
      expect(pre202.summary.usableUnits).toBe(10);
      expect(pre202.summary.availability).toBe('available');
      expect(pre202.summary.lowStock).toBe(false);
      expect(pre202.summary.warningText).toBeNull();

      const m102A = (await (await invCtx.get('/api/v1/stores/A/inventory?medicineId=M102', { headers: invAHeaders })).json()) as InventoryView;
      expect(m102A.summary.usableUnits).toBe(9);
      expect(m102A.summary.lowStock).toBe(true);
      expect(m102A.summary.warningText).toBe('Store A · M102 · 9 usable units remaining');

      const m103A = (await (await invCtx.get('/api/v1/stores/A/inventory?medicineId=M103', { headers: invAHeaders })).json()) as InventoryView;
      expect(m103A.summary.usableUnits).toBe(0);
      expect(m103A.summary.availability).toBe('expiredOnly');
      expect(m103A.summary.lowStock).toBe(true);
      expect(m103A.summary.warningText).toBe('Store A · M103 · 0 usable units remaining');

      // 2. Live supply confirmation on unflagged M202 at Store A (10 -> 9)
      const counterSignedIn = await signInStaff(counterCtx, 'S022', auth.password!);
      const counterA = await selectWorkspace(counterCtx, counterSignedIn, ['C22']);

      const opened = await openPrescription(counterCtx, counterA, C005);
      const reqId = opened.body.requestId;

      const selectLine = await counterCtx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opened.opVersion),
        data: { expectedRevision: 1, medicineId: 'M202', units: 1 },
      });
      expect(selectLine.status()).toBe(200);
      const readyOpVersion = await fetchOpVersion(counterCtx, counterA, reqId);

      const confirmRes = await counterCtx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, readyOpVersion),
        data: { expectedRevision: 2 },
      });
      expect(confirmRes.status()).toBe(200);
      const receipt = (await confirmRes.json()) as {
        lines: Array<{ usableBefore: number; usableAfter: number; lowStock: boolean; warningText: string | null }>;
      };
      expect(receipt.lines[0]).toMatchObject({
        usableBefore: 10,
        usableAfter: 9,
        lowStock: true,
        warningText: 'Store A · M202 · 9 usable units remaining',
      });

      // 3. Fresh lookup at Store A immediately reflects the 10 -> 9 low-stock warning
      const post202A = (await (await invCtx.get('/api/v1/stores/A/inventory?medicineId=M202', { headers: invAHeaders })).json()) as InventoryView;
      expect(post202A.summary.usableUnits).toBe(9);
      expect(post202A.summary.lowStock).toBe(true);
      expect(post202A.summary.warningText).toBe('Store A · M202 · 9 usable units remaining');

      // 4. Switch S023 workspace to Store B: M202 = 24 (no warning), M102 = 11 (no warning), M103 = 0 outOfStock (warning), Store A denied
      const invB = await selectWorkspace(invCtx, invA, ['I23B']);
      const invBHeaders = { 'X-Context-Version': String(invB.contextVersion) };

      const m202B = (await (await invCtx.get('/api/v1/stores/B/inventory?medicineId=M202', { headers: invBHeaders })).json()) as InventoryView;
      expect(m202B.summary.usableUnits).toBe(24);
      expect(m202B.summary.lowStock).toBe(false);
      expect(m202B.summary.warningText).toBeNull();

      const m102B = (await (await invCtx.get('/api/v1/stores/B/inventory?medicineId=M102', { headers: invBHeaders })).json()) as InventoryView;
      expect(m102B.summary.usableUnits).toBe(11);
      expect(m102B.summary.lowStock).toBe(false);
      expect(m102B.summary.warningText).toBeNull();

      const m103B = (await (await invCtx.get('/api/v1/stores/B/inventory?medicineId=M103', { headers: invBHeaders })).json()) as InventoryView;
      expect(m103B.summary.usableUnits).toBe(0);
      expect(m103B.summary.availability).toBe('outOfStock');
      expect(m103B.summary.lowStock).toBe(true);
      expect(m103B.summary.warningText).toBe('Store B · M103 · 0 usable units remaining');

      const deniedStoreA = await invCtx.get('/api/v1/stores/A/inventory?medicineId=M202', { headers: invBHeaders });
      await expectProblemDetails(deniedStoreA, 403, { expectedCode: 'accessDenied' });

      await logoutStaff(counterCtx, counterA);
      await logoutStaff(invCtx, invB);
    } finally {
      await Promise.all([invCtx.dispose(), counterCtx.dispose()]);
    }
  });
});
