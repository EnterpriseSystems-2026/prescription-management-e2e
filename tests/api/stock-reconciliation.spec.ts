import { expect, test } from '@playwright/test';
import {
  createIsolatedApiContext,
  expectProblemDetails,
  logoutStaff,
  selectWorkspace,
  signInStaff,
} from '../../src/support/api-client';
import { getAuthTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();

interface StockSummary {
  storeId: string;
  medicineId: string;
  medicineName: string;
  businessDate: string;
  dobCheck: boolean;
  usableUnits: number;
  availability: string;
  lowStock: boolean;
  warningText: string | null;
}

interface BatchView {
  batchId: string;
  lotCode: string;
  expiresOn: string;
  onHand: number;
  usableUnits: number;
}

interface InventoryView {
  summary: StockSummary;
  physicalUnits: number;
  batches: BatchView[];
}

test.describe('KAN-58 · Store stock reconciliation, expiry classification, and isolation', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-58 stock reconciliation tests.',
  );

  test('reconciles physical vs usable units, batch ordering, low-stock threshold (9 vs 10 vs 11), and store isolation', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S006', auth.password!);
      const mgr = await selectWorkspace(ctx, signedIn, ['MA', 'MB']);
      const headers = { 'X-Context-Version': String(mgr.contextVersion) };

      // M101 at Store A: exactly 10 usable -> NOT lowStock (threshold is < 10)
      const a101Res = await ctx.get('/api/v1/stores/A/inventory?medicineId=M101', { headers });
      expect(a101Res.status()).toBe(200);
      const a101 = (await a101Res.json()) as InventoryView;
      expect(a101.physicalUnits).toBe(10);
      expect(a101.summary.usableUnits).toBe(10);
      expect(a101.summary.availability).toBe('available');
      expect(a101.summary.lowStock).toBe(false);
      expect(a101.summary.warningText).toBeNull();
      expect(a101.summary.dobCheck).toBe(true);

      // M102 at Store A: 5 expired + 4 usable (2028-03-01) + 5 usable (2028-09-01) = 14 physical, 9 usable -> lowStock = true
      const a102Res = await ctx.get('/api/v1/stores/A/inventory?medicineId=M102', { headers });
      expect(a102Res.status()).toBe(200);
      const a102 = (await a102Res.json()) as InventoryView;
      expect(a102.physicalUnits).toBe(14);
      expect(a102.summary.usableUnits).toBe(9);
      expect(a102.summary.availability).toBe('available');
      expect(a102.summary.lowStock).toBe(true);
      expect(a102.summary.warningText).toContain('9 usable units');
      expect(a102.summary.dobCheck).toBe(false);

      // Batches must be ordered by expiresOn ASC, then batchId ASC
      expect(a102.batches.map((b) => b.batchId)).toEqual(['BA2E', 'BA2A', 'BA2B']);
      expect(a102.batches[0].onHand).toBe(5);
      expect(a102.batches[0].usableUnits).toBe(0); // Expired batch contributes 0 usable
      expect(a102.batches[1].usableUnits).toBe(4);
      expect(a102.batches[2].usableUnits).toBe(5);

      // M102 at Store B: 11 usable -> isolated from Store A's low-stock warning
      const b102Res = await ctx.get('/api/v1/stores/B/inventory?medicineId=M102', { headers });
      expect(b102Res.status()).toBe(200);
      const b102 = (await b102Res.json()) as InventoryView;
      expect(b102.physicalUnits).toBe(11);
      expect(b102.summary.usableUnits).toBe(11);
      expect(b102.summary.lowStock).toBe(false);
      expect(b102.summary.warningText).toBeNull();

      await logoutStaff(ctx, mgr);
    } finally {
      await ctx.dispose();
    }
  });

  test('distinguishes expiredOnly (Store A) from outOfStock (Store B), returns 404 unknownMedicine, and validates query parameters', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S009', auth.password!);
      const admin = await selectWorkspace(ctx, signedIn, ['ORG']);
      const headers = { 'X-Context-Version': String(admin.contextVersion) };

      // M103 at Store A: positive physical (7) with 0 usable -> expiredOnly
      const a103Res = await ctx.get('/api/v1/stores/A/inventory?medicineId=M103', { headers });
      expect(a103Res.status()).toBe(200);
      const a103 = (await a103Res.json()) as InventoryView;
      expect(a103.physicalUnits).toBe(7);
      expect(a103.summary.usableUnits).toBe(0);
      expect(a103.summary.availability).toBe('expiredOnly');
      expect(a103.summary.lowStock).toBe(true);

      // M103 at Store B: known medicine with 0 local batches -> outOfStock
      const b103Res = await ctx.get('/api/v1/stores/B/inventory?medicineId=M103', { headers });
      expect(b103Res.status()).toBe(200);
      const b103 = (await b103Res.json()) as InventoryView;
      expect(b103.physicalUnits).toBe(0);
      expect(b103.summary.usableUnits).toBe(0);
      expect(b103.summary.availability).toBe('outOfStock');
      expect(b103.summary.lowStock).toBe(true);
      expect(b103.batches).toEqual([]);

      // Unknown medicine -> 404 unknownMedicine (after scope passes)
      const unknownMed = await ctx.get('/api/v1/stores/A/availability?medicineId=M999', { headers });
      await expectProblemDetails(unknownMed, 404, { expectedCode: 'unknownMedicine' });

      // Missing medicineId or extra query parameter -> 400 invalidRequest
      const missingParam = await ctx.get('/api/v1/stores/A/availability', { headers });
      await expectProblemDetails(missingParam, 400, { expectedCode: 'invalidRequest' });

      const extraParam = await ctx.get('/api/v1/stores/A/availability?medicineId=M101&extra=1', { headers });
      await expectProblemDetails(extraParam, 400, { expectedCode: 'invalidRequest' });

      await logoutStaff(ctx, admin);
    } finally {
      await ctx.dispose();
    }
  });
});
