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
const C006 = { customerId: 'C006', name: 'Kiran Silva', birthDate: '1991-05-10' };

interface ReportRow {
  receiptRef: string;
  completedAt: string;
  storeId: string;
  customerId: string;
  medicineId: string;
  units: number;
}

interface ReportPage {
  filters: {
    storeIds: string[];
    from: string | null;
    to: string | null;
    customerId: string | null;
    medicineId: string | null;
  };
  totalPrescriptions: number;
  totalUnits: number;
  totalRows: number;
  page: number;
  pageSize: number;
  rows: ReportRow[];
}

test.describe('KAN-82 · Prescription reporting across six filter sets, scope/privacy checks, and live retry reconciliation', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-82 prescription reporting tests.',
  );

  test('reconciles all six filter sets, rejects reversed dates and wrong-store/role access, omits clinical fields, and proves live retry does not inflate totals', async () => {
    const mgrCtx = await createIsolatedApiContext();
    const counterCtx = await createIsolatedApiContext();
    try {
      // 1. Single-store Manager A (S024 with M24A only) is denied Store B report
      const mgrSignedIn = await signInStaff(mgrCtx, 'S024', auth.password!);
      const mgrA = await selectWorkspace(mgrCtx, mgrSignedIn, ['M24A']);

      const wrongStore = await mgrCtx.get('/api/v1/reports/prescriptions?storeId=B', {
        headers: { 'X-Context-Version': String(mgrA.contextVersion) },
      });
      await expectProblemDetails(wrongStore, 403, { expectedCode: 'accessDenied' });

      // 2. Multi-store Manager A+B validates all six filter sets on bounded November 2026 C006 fixtures
      const mgrAB = await selectWorkspace(mgrCtx, mgrA, ['M24A', 'M24B']);
      const headers = { 'X-Context-Version': String(mgrAB.contextVersion) };

      // Set 1: All authorised stores (A+B) in 2026-11-01..2026-11-30 for C006 -> 3 prescriptions, 9 units
      const allRes = await mgrCtx.get(
        '/api/v1/reports/prescriptions?from=2026-11-01&to=2026-11-30&customerId=C006',
        { headers },
      );
      expect(allRes.status()).toBe(200);
      expect(allRes.headers()['cache-control']?.toLowerCase()).toContain('no-store');
      const allRaw = await allRes.text();
      // Private/clinical fields must never appear in reporting responses
      expect(allRaw).not.toContain('Penicillin');
      expect(allRaw).not.toContain('Mild Asthma');
      expect(allRaw).not.toContain('1991-05-10');
      expect(allRaw).not.toContain('Meadow Close');

      const allPage = JSON.parse(allRaw) as ReportPage;
      expect(allPage.totalPrescriptions).toBe(3);
      expect(allPage.totalUnits).toBe(9);
      expect(allPage.totalRows).toBe(3);
      expect(allPage.rows.map((r) => r.receiptRef).sort()).toEqual(['RCPT-REP-A1', 'RCPT-REP-A2', 'RCPT-REP-B1']);
      for (const row of allPage.rows) {
        expect(Object.keys(row).sort()).toEqual([
          'completedAt',
          'customerId',
          'medicineId',
          'receiptRef',
          'storeId',
          'units',
        ]);
      }

      // Set 2: Date filter (2026-11-15 only) -> 2 prescriptions (A2 + B1), 7 units
      const datePage = (await (
        await mgrCtx.get('/api/v1/reports/prescriptions?from=2026-11-15&to=2026-11-15&customerId=C006', { headers })
      ).json()) as ReportPage;
      expect(datePage.totalPrescriptions).toBe(2);
      expect(datePage.totalUnits).toBe(7);
      expect(datePage.rows.map((r) => r.receiptRef).sort()).toEqual(['RCPT-REP-A2', 'RCPT-REP-B1']);

      // Set 3: Customer + single-store filter (Store A, C006) -> 2 prescriptions (A1 + A2), 5 units
      const custStorePage = (await (
        await mgrCtx.get('/api/v1/reports/prescriptions?storeId=A&from=2026-11-01&to=2026-11-30&customerId=C006', {
          headers,
        })
      ).json()) as ReportPage;
      expect(custStorePage.totalPrescriptions).toBe(2);
      expect(custStorePage.totalUnits).toBe(5);
      expect(custStorePage.rows.map((r) => r.receiptRef).sort()).toEqual(['RCPT-REP-A1', 'RCPT-REP-A2']);

      // Set 4: Medicine filter (M101 across A+B, C006) -> 2 prescriptions (A1 + B1), 6 units
      const medPage = (await (
        await mgrCtx.get('/api/v1/reports/prescriptions?from=2026-11-01&to=2026-11-30&customerId=C006&medicineId=M101', {
          headers,
        })
      ).json()) as ReportPage;
      expect(medPage.totalPrescriptions).toBe(2);
      expect(medPage.totalUnits).toBe(6);
      expect(medPage.rows.map((r) => r.receiptRef).sort()).toEqual(['RCPT-REP-A1', 'RCPT-REP-B1']);

      // Set 5: Combined filter (Store A + 2026-11-10 + C006 + M101) -> 1 prescription (A1), 2 units
      const combinedPage = (await (
        await mgrCtx.get(
          '/api/v1/reports/prescriptions?storeId=A&from=2026-11-10&to=2026-11-10&customerId=C006&medicineId=M101',
          { headers },
        )
      ).json()) as ReportPage;
      expect(combinedPage.totalPrescriptions).toBe(1);
      expect(combinedPage.totalUnits).toBe(2);
      expect(combinedPage.rows.map((r) => r.receiptRef)).toEqual(['RCPT-REP-A1']);

      // Set 6: Empty set (2026-01-01..2026-01-02) -> 0 prescriptions, 0 units, empty rows
      const emptyPage = (await (
        await mgrCtx.get('/api/v1/reports/prescriptions?from=2026-01-01&to=2026-01-02&customerId=C006', { headers })
      ).json()) as ReportPage;
      expect(emptyPage.totalPrescriptions).toBe(0);
      expect(emptyPage.totalUnits).toBe(0);
      expect(emptyPage.totalRows).toBe(0);
      expect(emptyPage.rows).toEqual([]);

      // Reversed dates (from > to) -> 422 invalidInput
      const reversedDates = await mgrCtx.get('/api/v1/reports/prescriptions?from=2026-11-20&to=2026-11-10', {
        headers,
      });
      await expectProblemDetails(reversedDates, 422, { expectedCode: 'invalidInput' });

      // 3. Counter role (S025) is denied reporting, then performs a live supply + idempotent retry on M203 (2 units)
      const counterSignedIn = await signInStaff(counterCtx, 'S025', auth.password!);
      const counterA = await selectWorkspace(counterCtx, counterSignedIn, ['C25']);

      const counterDenied = await counterCtx.get('/api/v1/reports/prescriptions?storeId=A', {
        headers: { 'X-Context-Version': String(counterA.contextVersion) },
      });
      await expectProblemDetails(counterDenied, 403, { expectedCode: 'accessDenied' });

      const opened = await openPrescription(counterCtx, counterA, C006);
      const reqId = opened.body.requestId;

      const selectLine = await counterCtx.patch(`/api/v1/prescriptions/${reqId}`, {
        headers: counterWriteHeaders(counterA, opened.opVersion),
        data: { expectedRevision: 1, medicineId: 'M203', units: 2 },
      });
      expect(selectLine.status()).toBe(200);
      const readyOpVersion = await fetchOpVersion(counterCtx, counterA, reqId);

      const confirm1 = await counterCtx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, readyOpVersion, newOperationId()),
        data: { expectedRevision: 2 },
      });
      expect(confirm1.status()).toBe(200);
      const receipt1 = (await confirm1.json()) as { receiptRef: string };

      // Immediate retry on the same revision recovers the exact same receiptRef
      const confirmRetry = await counterCtx.post(`/api/v1/prescriptions/${reqId}/confirm`, {
        headers: counterWriteHeaders(counterA, readyOpVersion, newOperationId()),
        data: { expectedRevision: 2 },
      });
      expect(confirmRetry.status()).toBe(200);
      const receiptRetry = (await confirmRetry.json()) as { receiptRef: string };
      expect(receiptRetry.receiptRef).toBe(receipt1.receiptRef);

      // Live report for Store A + C006 + M203 must show exactly 1 prescription and 2 units (never inflated by retry)
      const liveReportRes = await mgrCtx.get(
        '/api/v1/reports/prescriptions?storeId=A&customerId=C006&medicineId=M203',
        { headers },
      );
      expect(liveReportRes.status()).toBe(200);
      const liveReport = (await liveReportRes.json()) as ReportPage;
      expect(liveReport.totalPrescriptions).toBe(1);
      expect(liveReport.totalUnits).toBe(2);
      expect(liveReport.totalRows).toBe(1);
      expect(liveReport.rows[0].receiptRef).toBe(receipt1.receiptRef);
      expect(liveReport.rows[0].storeId).toBe('A');
      expect(liveReport.rows[0].units).toBe(2);

      await logoutStaff(counterCtx, counterA);
      await logoutStaff(mgrCtx, mgrAB);
    } finally {
      await Promise.all([mgrCtx.dispose(), counterCtx.dispose()]);
    }
  });
});
