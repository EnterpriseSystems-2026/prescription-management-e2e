import { expect, test } from '@playwright/test';
import {
  counterWriteHeaders,
  createIsolatedApiContext,
  expectProblemDetails,
  fetchOpVersion,
  logoutStaff,
  newOperationId,
  openPrescription,
  selectWorkspace,
  signInStaff,
} from '../../src/support/api-client';
import { getAuthTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();
const C005 = { customerId: 'C005', name: 'Nadia Perera', birthDate: '1988-08-20' };

interface ReceiptLine {
  medicineId: string;
  units: number;
  usableBefore: number;
  usableAfter: number;
  lowStock: boolean;
  warningText: string | null;
}

interface Receipt {
  receiptRef: string;
  requestId: string;
  revision: number;
  customerId: string;
  storeId: string;
  completedAt: string;
  lines: ReceiptLine[];
}

interface CompletedEnvelope {
  requestId: string;
  customerId: string;
  storeId: string;
  revision: number;
  state: string;
  line: { medicineId: string; units: number };
  next: string;
  receipt: Receipt;
}

test.describe('KAN-70 · Atomic supply confirmation, idempotent recovery, reconcile fence, and direct-call guards', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-70 supply confirmation tests.',
  );

  test('confirms flagged M201 exactly once (Store A 10->9, Store B 24 unchanged), recovers same receipt on retry/GET, and updates medication history', async () => {
    const ctx = await createIsolatedApiContext();
    const storeBCtx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S018', auth.password!);
      const counterA = await selectWorkspace(ctx, signedIn, ['C18']);

      const opened = await openPrescription(ctx, counterA, C005);
      const reqId = opened.body.requestId;

      // Select flagged M201 (1 unit) -> pendingId (rev 2)
      const selectLine = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opened.opVersion),
        data: { expectedRevision: 1, medicineId: 'M201', units: 1 },
      });
      expect(selectLine.status()).toBe(200);
      let opVersion = await fetchOpVersion(ctx, counterA, reqId);

      // AC8 guard: direct confirm before productDob is rejected (409 notReady)
      const prematureConfirm = await ctx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 2 },
      });
      await expectProblemDetails(prematureConfirm, 409, { expectedCode: 'notReady' });
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      // Pass productDob -> ready (rev 2)
      const passDob = await ctx.post(`/api/v1/prescriptions/${reqId}/verifications`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'pass' },
      });
      expect(passDob.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      // Confirm supply -> 200 OK Receipt, Store A M201 10 -> 9 with low-stock warning
      const confirmOpId = newOperationId();
      const confirmRes = await ctx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, opVersion, confirmOpId),
        data: { expectedRevision: 2 },
      });
      expect(confirmRes.status()).toBe(200);
      const receipt = (await confirmRes.json()) as Receipt;
      expect(receipt.receiptRef.length).toBeGreaterThan(0);
      expect(receipt.requestId).toBe(reqId);
      expect(receipt.revision).toBe(2);
      expect(receipt.customerId).toBe('C005');
      expect(receipt.storeId).toBe('A');
      expect(receipt.completedAt).toBeTruthy();
      expect(receipt.lines).toHaveLength(1);
      expect(receipt.lines[0].medicineId).toBe('M201');
      expect(receipt.lines[0].units).toBe(1);
      expect(receipt.lines[0].usableBefore).toBe(10);
      expect(receipt.lines[0].usableAfter).toBe(9);
      expect(receipt.lines[0].lowStock).toBe(true);
      expect(receipt.lines[0].warningText).toContain('9 usable units');

      // Idempotent retry on same revision returns exact same receiptRef without double-deducting stock
      const retryRes = await ctx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, opVersion, newOperationId()),
        data: { expectedRevision: 2 },
      });
      expect(retryRes.status()).toBe(200);
      const retryReceipt = (await retryRes.json()) as Receipt;
      expect(retryReceipt).toEqual(receipt);
      expect(retryReceipt.lines[0].usableAfter).toBe(9);

      // GET /api/v1/prescriptions/{id} recovers the frozen completed envelope with the same receipt
      const recoverRes = await ctx.get(`/api/v1/prescriptions/${reqId}`, {
        headers: { 'X-Context-Version': String(counterA.contextVersion) },
      });
      expect(recoverRes.status()).toBe(200);
      const envelope = (await recoverRes.json()) as CompletedEnvelope;
      expect(envelope.state).toBe('completed');
      expect(envelope.next).toBe('receipt');
      expect(envelope.receipt).toEqual(receipt);
      expect(envelope.receipt.lines[0].usableAfter).toBe(9);

      // Verify Store A M201 is 9 usable (not 8) and Store B M201 remains 24 usable
      const availA = await ctx.get('/api/v1/stores/A/availability?medicineId=M201', {
        headers: { 'X-Context-Version': String(counterA.contextVersion) },
      });
      expect(availA.status()).toBe(200);
      const availABody = (await availA.json()) as { usableUnits: number; lowStock: boolean };
      expect(availABody.usableUnits).toBe(9);
      expect(availABody.lowStock).toBe(true);

      const signedInB = await signInStaff(storeBCtx, 'S004', auth.password!);
      const counterB = await selectWorkspace(storeBCtx, signedInB, ['C4']);
      const availB = await storeBCtx.get('/api/v1/stores/B/availability?medicineId=M201', {
        headers: { 'X-Context-Version': String(counterB.contextVersion) },
      });
      expect(availB.status()).toBe(200);
      const availBBody = (await availB.json()) as { usableUnits: number; lowStock: boolean };
      expect(availBBody.usableUnits).toBe(24);
      expect(availBBody.lowStock).toBe(false);

      // Open a fresh encounter for C005 to verify the completed M201 supply appears in medication history
      const freshOpen = await openPrescription(ctx, counterA, C005);
      const histRes = await ctx.get('/api/v1/customers/C005/medication-history', {
        headers: {
          'X-Context-Version': String(counterA.contextVersion),
          'X-Request-Id': freshOpen.body.requestId,
        },
      });
      expect(histRes.status()).toBe(200);
      const hist = (await histRes.json()) as {
        status: string;
        entries: Array<{ source: string; medicineName: string }>;
      };
      expect(hist.status).toBe('recorded');
      expect(
        hist.entries.some((e) => e.source === 'completed' && e.medicineName === 'Synthetic Supply Medicine 201'),
      ).toBe(true);

      await logoutStaff(storeBCtx, counterB);
      await logoutStaff(ctx, counterA);
    } finally {
      await Promise.all([ctx.dispose(), storeBCtx.dispose()]);
    }
  });

  test('enforces invalid quantity/product, insufficient stock rollback, post-edit/refusal direct-call guards, and reconcile fence', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S019', auth.password!);
      const counterA = await selectWorkspace(ctx, signedIn, ['C19']);

      const opened = await openPrescription(ctx, counterA, C005);
      const reqId = opened.body.requestId;
      let opVersion = opened.opVersion;

      // A malformed write must not reserve a slot or advance the generation.
      for (const key of ['X-Operation-Id', 'X-Operation-Version']) {
        const headers = counterWriteHeaders(counterA, opVersion);
        delete headers[key];
        const rejected = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
          headers,
          data: { expectedRevision: 1, medicineId: 'M102', units: 1 },
        });
        await expectProblemDetails(rejected, 400, { expectedCode: 'invalidRequest' });
        expect(await fetchOpVersion(ctx, counterA, reqId)).toBe(opVersion);
      }

      for (const [units, status, expectedCode] of [[-1, 422, 'invalidQuantity'], [1.5, 400, 'invalidRequest']] as const) {
        const invalid = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
          headers: counterWriteHeaders(counterA, opVersion),
          data: { expectedRevision: 1, medicineId: 'M102', units },
        });
        await expectProblemDetails(invalid, status, { expectedCode });
        opVersion = await fetchOpVersion(ctx, counterA, reqId);
      }

      // Invalid quantity (0) -> 422 invalidQuantity
      const zeroQty = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 1, medicineId: 'M102', units: 0 },
      });
      await expectProblemDetails(zeroQty, 422, { expectedCode: 'invalidQuantity' });
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      // Unknown medicine -> 404 notFound
      const badMed = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 1, medicineId: 'M999', units: 1 },
      });
      await expectProblemDetails(badMed, 404, { expectedCode: 'notFound' });
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      // Insufficient stock (50 > 9 usable on M102 at Store A) -> 409 insufficientStock
      const tooMany = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 1, medicineId: 'M102', units: 50 },
      });
      await expectProblemDetails(tooMany, 409, { expectedCode: 'insufficientStock' });
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      // Reconcile fence advances generation and blocks delayed writes using the fenced X-Operation-Version
      const fenceOpId = newOperationId();
      const fenced = await ctx.post(`/api/v1/prescriptions/${reqId}/reconcile`, {
        headers: counterWriteHeaders(counterA, opVersion, fenceOpId),
        data: { expectedRevision: 1, action: 'fence' },
      });
      expect(fenced.status()).toBe(200);
      expect(await fenced.json()).toEqual({ operationStatus: 'aborted' });

      // Delayed write attempting to reuse the fenced opVersion is rejected (409 staleRevision)
      const delayedWrite = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 1, medicineId: 'M102', units: 1 },
      });
      await expectProblemDetails(delayedWrite, 409, { expectedCode: 'staleRevision' });

      // Refresh opVersion, select M102 (rev 2 ready), then edit line (rev 3 draft) -> direct confirm rejected (409 notReady)
      opVersion = await fetchOpVersion(ctx, counterA, reqId);
      const selectValid = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 1, medicineId: 'M102', units: 1 },
      });
      expect(selectValid.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      const editLine = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 2, medicineId: 'M102', units: 2 },
      });
      expect(editLine.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      const oldConfirmation = await ctx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 2 },
      });
      await expectProblemDetails(oldConfirmation, 409, { expectedCode: 'staleRevision' });
      opVersion = await fetchOpVersion(ctx, counterA, reqId);

      const confirmAfterEdit = await ctx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, opVersion),
        data: { expectedRevision: 3 },
      });
      await expectProblemDetails(confirmAfterEdit, 409, { expectedCode: 'notReady' });

      await logoutStaff(ctx, counterA);
    } finally {
      await ctx.dispose();
    }
  });
});
