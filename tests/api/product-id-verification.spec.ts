import { expect, test } from '@playwright/test';
import {
  counterWriteHeaders,
  createIsolatedApiContext,
  expectProblemDetails,
  fetchOpVersion,
  logoutStaff,
  openPrescription,
  type PrescriptionDraft,
  selectWorkspace,
  signInStaff,
} from '../../src/support/api-client';
import { getAuthTestConfig } from '../../src/support/env';

const auth = getAuthTestConfig();

const C001 = { customerId: 'C001', name: 'Amara Perera', birthDate: '1985-04-12' };

interface VerificationStatus {
  requestId: string;
  revision: number;
  state: string;
  productOutcome: string | null;
}

test.describe('KAN-66 · Product ID verification (M101 vs M102), refusal, edits, and cancel', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-66 product ID verification tests.',
  );

  test('compares unflagged M102 vs flagged M101, rejects raw documents, and enforces fail/unavailable refusals with unchanged stock', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S016', auth.password!);
      const counter = await selectWorkspace(ctx, signedIn, ['C16']);

      // 1. Unflagged medicine M102 -> moves straight from draft (rev 1) to ready (rev 2)
      const unflaggedOpen = await openPrescription(ctx, counter, C001);
      const selectM102 = await ctx.patch(`/api/v1/prescriptions/${unflaggedOpen.body.requestId}`, {
        headers: counterWriteHeaders(counter, unflaggedOpen.opVersion),
        data: { expectedRevision: 1, medicineId: 'M102', units: 1 },
      });
      expect(selectM102.status()).toBe(200);
      const m102OpVersion = await fetchOpVersion(ctx, counter, unflaggedOpen.body.requestId);
      const m102Draft = (await selectM102.json()) as PrescriptionDraft;
      expect(m102Draft.revision).toBe(2);
      expect(m102Draft.state).toBe('ready');
      expect(m102Draft.next).toBe('confirm');
      expect(m102Draft.line).toEqual({ medicineId: 'M102', units: 1 });

      // Submitting productDob on an unflagged ready request is rejected (409 notReady)
      const unexpectedDob = await ctx.post(`/api/v1/prescriptions/${unflaggedOpen.body.requestId}/verifications`, {
        headers: counterWriteHeaders(counter, m102OpVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'pass' },
      });
      await expectProblemDetails(unexpectedDob, 409, { expectedCode: 'notReady' });

      // 2. Flagged medicine M101 -> pendingId (rev 2, next: productDob)
      const failOpen = await openPrescription(ctx, counter, C001);
      const selectM101 = await ctx.patch(`/api/v1/prescriptions/${failOpen.body.requestId}`, {
        headers: counterWriteHeaders(counter, failOpen.opVersion),
        data: { expectedRevision: 1, medicineId: 'M101', units: 1 },
      });
      expect(selectM101.status()).toBe(200);
      const m101Draft = (await selectM101.json()) as PrescriptionDraft;
      expect(m101Draft.revision).toBe(2);
      expect(m101Draft.state).toBe('pendingId');
      expect(m101Draft.next).toBe('productDob');

      // Status read while pendingId returns VerificationStatus with null productOutcome
      const pendingStatusRes = await ctx.get(`/api/v1/prescriptions/${failOpen.body.requestId}`, {
        headers: { 'X-Context-Version': String(counter.contextVersion) },
      });
      expect(pendingStatusRes.status()).toBe(200);
      const m101OpVersion = pendingStatusRes.headers()['x-operation-version']!;
      expect(m101OpVersion).toBeTruthy();
      const pendingStatus = (await pendingStatusRes.json()) as VerificationStatus;
      expect(pendingStatus).toEqual({
        requestId: failOpen.body.requestId,
        revision: 2,
        state: 'pendingId',
        productOutcome: null,
      });

      // Raw document fields rejected (400 invalidRequest); invalid outcome rejected (422 invalidInput)
      const rawDoc = await ctx.post(`/api/v1/prescriptions/${failOpen.body.requestId}/verifications`, {
        headers: counterWriteHeaders(counter, m101OpVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'pass', documentNumber: 'PASS-SYN-01' },
      });
      await expectProblemDetails(rawDoc, 400, { expectedCode: 'invalidRequest' });

      const badOutcome = await ctx.post(`/api/v1/prescriptions/${failOpen.body.requestId}/verifications`, {
        headers: counterWriteHeaders(counter, m101OpVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'skip' },
      });
      await expectProblemDetails(badOutcome, 422, { expectedCode: 'invalidInput' });

      // Refresh operation version after the aborted 422 attempt consumed the previous generation
      const freshM101OpVersion = await fetchOpVersion(ctx, counter, failOpen.body.requestId);
      expect(freshM101OpVersion).not.toBe(m101OpVersion);

      // Record productDob = fail -> refused, binding cleared, terminal locked
      const failDecision = await ctx.post(`/api/v1/prescriptions/${failOpen.body.requestId}/verifications`, {
        headers: counterWriteHeaders(counter, freshM101OpVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'fail' },
      });
      expect(failDecision.status()).toBe(200);
      const refusedBody = (await failDecision.json()) as PrescriptionDraft;
      expect(refusedBody.state).toBe('refused');
      expect(refusedBody.next).toBe('stop');

      // Encounter binding was cleared by refusal -> customer profile read denied
      const profileAfterRefusal = await ctx.get('/api/v1/customers/C001', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': failOpen.body.requestId,
        },
      });
      await expectProblemDetails(profileAfterRefusal, 403, { expectedCode: 'accessDenied' });

      // Status recovery after refusal still exposes VerificationStatus metadata
      const refusedStatusRes = await ctx.get(`/api/v1/prescriptions/${failOpen.body.requestId}`, {
        headers: { 'X-Context-Version': String(counter.contextVersion) },
      });
      expect(refusedStatusRes.status()).toBe(200);
      const refusedOpVersion = refusedStatusRes.headers()['x-operation-version']!;
      expect(refusedOpVersion).toBeTruthy();
      const refusedStatus = (await refusedStatusRes.json()) as VerificationStatus;
      expect(refusedStatus).toEqual({
        requestId: failOpen.body.requestId,
        revision: 2,
        state: 'refused',
        productOutcome: 'fail',
      });

      // Cannot overwrite refused decision or cancel a refused request (409 staleRevision on reservation)
      const cancelRefused = await ctx.post(`/api/v1/prescriptions/${failOpen.body.requestId}/cancel`, {
        headers: counterWriteHeaders(counter, refusedOpVersion),
        data: { expectedRevision: 2 },
      });
      await expectProblemDetails(cancelRefused, 409, { expectedCode: 'staleRevision' });

      // 3. Flagged M101 with productDob = unavailable -> refused with productOutcome = unavailable
      const unavailOpen = await openPrescription(ctx, counter, C001);
      const selectUnavail = await ctx.patch(`/api/v1/prescriptions/${unavailOpen.body.requestId}`, {
        headers: counterWriteHeaders(counter, unavailOpen.opVersion),
        data: { expectedRevision: 1, medicineId: 'M101', units: 1 },
      });
      expect(selectUnavail.status()).toBe(200);
      const unavailOpVersion = await fetchOpVersion(ctx, counter, unavailOpen.body.requestId);

      const unavailDecision = await ctx.post(`/api/v1/prescriptions/${unavailOpen.body.requestId}/verifications`, {
        headers: counterWriteHeaders(counter, unavailOpVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'unavailable' },
      });
      expect(unavailDecision.status()).toBe(200);
      expect(((await unavailDecision.json()) as PrescriptionDraft).state).toBe('refused');

      const unavailStatusRes = await ctx.get(`/api/v1/prescriptions/${unavailOpen.body.requestId}`, {
        headers: { 'X-Context-Version': String(counter.contextVersion) },
      });
      expect(unavailStatusRes.status()).toBe(200);
      expect((await unavailStatusRes.json()) as VerificationStatus).toEqual({
        requestId: unavailOpen.body.requestId,
        revision: 2,
        state: 'refused',
        productOutcome: 'unavailable',
      });

      // Neither a failed check nor unavailable evidence permits a direct confirmation.
      for (const requestId of [failOpen.body.requestId, unavailOpen.body.requestId]) {
        const version = await fetchOpVersion(ctx, counter, requestId);
        const denied = await ctx.post(`/api/v1/prescriptions/${requestId}/confirm`, {
          headers: counterWriteHeaders(counter, version),
          data: { expectedRevision: 2 },
        });
        await expectProblemDetails(denied, 409, { expectedCode: 'staleRevision' });
      }

      // M101 must remain unchanged after both direct calls.
      const availM101 = await ctx.get('/api/v1/stores/A/availability?medicineId=M101', {
        headers: { 'X-Context-Version': String(counter.contextVersion) },
      });
      expect(availM101.status()).toBe(200);
      expect(((await availM101.json()) as { usableUnits: number }).usableUnits).toBe(10);

      await logoutStaff(ctx, counter);
    } finally {
      await ctx.dispose();
    }
  });

  test('passes productDob, invalidates prior checks on quantity/product edits requiring fresh rematch, and cancels cleanly', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S017', auth.password!);
      const counter = await selectWorkspace(ctx, signedIn, ['C17']);

      // Open -> select flagged M101 (units 1) -> pass productDob
      const opened = await openPrescription(ctx, counter, C001);
      const reqId = opened.body.requestId;

      const selectLine = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counter, opened.opVersion),
        data: { expectedRevision: 1, medicineId: 'M101', units: 1 },
      });
      expect(selectLine.status()).toBe(200);
      let opVersion = await fetchOpVersion(ctx, counter, reqId);

      const passDob = await ctx.post(`/api/v1/prescriptions/${reqId}/verifications`, {
        headers: counterWriteHeaders(counter, opVersion),
        data: { expectedRevision: 2, type: 'productDob', outcome: 'pass' },
      });
      expect(passDob.status()).toBe(200);
      const readyBody = (await passDob.json()) as PrescriptionDraft;
      expect(readyBody.state).toBe('ready');
      expect(readyBody.next).toBe('confirm');

      const readyStatusRes = await ctx.get(`/api/v1/prescriptions/${reqId}`, {
        headers: { 'X-Context-Version': String(counter.contextVersion) },
      });
      expect(readyStatusRes.status()).toBe(200);
      opVersion = readyStatusRes.headers()['x-operation-version']!;
      expect((await readyStatusRes.json()) as VerificationStatus).toEqual({
        requestId: reqId,
        revision: 2,
        state: 'ready',
        productOutcome: 'pass',
      });

      // Edit quantity (1 -> 2): increments revision to 3, resets state to draft, clears binding
      const editQty = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counter, opVersion),
        data: { expectedRevision: 2, medicineId: 'M101', units: 2 },
      });
      expect(editQty.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counter, reqId);
      const rev3Body = (await editQty.json()) as PrescriptionDraft;
      expect(rev3Body.revision).toBe(3);
      expect(rev3Body.state).toBe('draft');
      expect(rev3Body.next).toBe('matchAgain');
      expect(rev3Body.line).toEqual({ medicineId: 'M101', units: 2 });

      // Binding cleared after edit -> customer profile denied until fresh rematch
      const deniedProfile = await ctx.get('/api/v1/customers/C001', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': reqId,
        },
      });
      await expectProblemDetails(deniedProfile, 403, { expectedCode: 'accessDenied' });

      // Fresh customer rematch on rev 3 re-evaluates flagged M101 -> pendingId (requires fresh productDob)
      const rematchRev3 = await ctx.post(`/api/v1/prescriptions/${reqId}/verifications`, {
        headers: counterWriteHeaders(counter, opVersion),
        data: { expectedRevision: 3, type: 'customerMatch', name: C001.name, birthDate: C001.birthDate },
      });
      expect(rematchRev3.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counter, reqId);
      const rev3Pending = (await rematchRev3.json()) as PrescriptionDraft;
      expect(rev3Pending.revision).toBe(3);
      expect(rev3Pending.state).toBe('pendingId');
      expect(rev3Pending.next).toBe('productDob');

      // Edit product (flagged M101 -> unflagged M102): increments revision to 4, resets to draft
      const editProduct = await ctx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counter, opVersion),
        data: { expectedRevision: 3, medicineId: 'M102', units: 1 },
      });
      expect(editProduct.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counter, reqId);
      const rev4Body = (await editProduct.json()) as PrescriptionDraft;
      expect(rev4Body.revision).toBe(4);
      expect(rev4Body.state).toBe('draft');
      expect(rev4Body.next).toBe('matchAgain');

      // Fresh customer rematch on rev 4 re-evaluates unflagged M102 -> ready
      const rematchRev4 = await ctx.post(`/api/v1/prescriptions/${reqId}/verifications`, {
        headers: counterWriteHeaders(counter, opVersion),
        data: { expectedRevision: 4, type: 'customerMatch', name: C001.name, birthDate: C001.birthDate },
      });
      expect(rematchRev4.status()).toBe(200);
      opVersion = await fetchOpVersion(ctx, counter, reqId);
      const rev4Ready = (await rematchRev4.json()) as PrescriptionDraft;
      expect(rev4Ready.revision).toBe(4);
      expect(rev4Ready.state).toBe('ready');
      expect(rev4Ready.next).toBe('confirm');

      // Cancel open request -> cancelled, binding cleared, stock unchanged
      const cancelled = await ctx.post(`/api/v1/prescriptions/${reqId}/cancel`, {
        headers: counterWriteHeaders(counter, opVersion),
        data: { expectedRevision: 4 },
      });
      expect(cancelled.status()).toBe(200);
      const cancelBody = (await cancelled.json()) as PrescriptionDraft;
      expect(cancelBody.state).toBe('cancelled');
      expect(cancelBody.next).toBe('stop');

      const availM101 = await ctx.get('/api/v1/stores/A/availability?medicineId=M101', {
        headers: { 'X-Context-Version': String(counter.contextVersion) },
      });
      expect(availM101.status()).toBe(200);
      expect(((await availM101.json()) as { usableUnits: number }).usableUnits).toBe(10);

      await logoutStaff(ctx, counter);
    } finally {
      await ctx.dispose();
    }
  });
});
