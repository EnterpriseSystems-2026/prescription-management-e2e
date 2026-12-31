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

test.describe('KAN-54 · Counter customer verification, match clearance, and rate limits', () => {
  test.skip(
    !auth.password,
    'Set PMS_TEST_PASSWORD against a disposable seeded MySQL 8.4 API instance to run KAN-54 customer match tests.',
  );

  test('matches active customer with normalised name, serves profile, and clears prior binding on failed lookup', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S013', auth.password!);
      const counter = await selectWorkspace(ctx, signedIn, ['C13']);

      // Match C001 using extra whitespace & mixed case -> 201 Created + Location
      const openRes = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: {
          customerId: 'C001',
          name: '  amara   PERERA  ',
          birthDate: '1985-04-12',
        },
      });
      expect(openRes.status()).toBe(201);
      expect(openRes.headers()['location']).toMatch(/^\/api\/v1\/prescriptions\/[a-f0-9]+$/);

      const draft = (await openRes.json()) as {
        requestId: string;
        customerId: string;
        storeId: string;
        revision: number;
        state: string;
        next: string;
      };
      expect(draft.customerId).toBe('C001');
      expect(draft.storeId).toBe('A');
      expect(draft.revision).toBe(1);
      expect(draft.state).toBe('draft');
      expect(draft.next).toBe('selectItem');

      // Verified profile read succeeds with bound X-Request-Id
      const profileRes = await ctx.get('/api/v1/customers/C001', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': draft.requestId,
        },
      });
      expect(profileRes.status()).toBe(200);
      const profile = (await profileRes.json()) as {
        customerId: string;
        name: string;
        age: number;
        active: boolean;
        allergies: { status: string; entries: string[] };
        conditions: { status: string; entries: string[] };
      };
      expect(profile.customerId).toBe('C001');
      expect(profile.name).toBe('Amara Perera');
      expect(profile.active).toBe(true);
      expect(profile.age).toBeGreaterThan(30);
      expect(profile.allergies.status).toBe('recorded');
      expect(profile.allergies.entries).toEqual(['Penicillin']);
      expect(profile.conditions.status).toBe('recorded');
      expect(profile.conditions.entries).toEqual(['Mild Asthma']);

      // Failed lookup (unknown customer C999) returns 403 matchFailed AND clears prior C001 binding
      const unknownRes = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: {
          customerId: 'C999',
          name: 'Unknown Person',
          birthDate: '1990-01-01',
        },
      });
      await expectProblemDetails(unknownRes, 403, { expectedCode: 'matchFailed' });

      // Previous C001 profile is now denied because the encounter slot was cleared
      const staleProfile = await ctx.get('/api/v1/customers/C001', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': draft.requestId,
        },
      });
      await expectProblemDetails(staleProfile, 403, { expectedCode: 'accessDenied' });

      // Inactive customer C003 is also denied with uniform 403 matchFailed
      const inactiveRes = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: {
          customerId: 'C003',
          name: 'Inactive Synthetic',
          birthDate: '1979-01-20',
        },
      });
      await expectProblemDetails(inactiveRes, 403, { expectedCode: 'matchFailed' });

      await logoutStaff(ctx, counter);
    } finally {
      await ctx.dispose();
    }
  });

  test('distinguishes same-name customers (C002 vs C001), enforces reviewedEmpty/unknown states, and supports draft recheck', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S014', auth.password!);
      const counter = await selectWorkspace(ctx, signedIn, ['C14']);

      // C002 shares C001's name ("Amara Perera") but has a different DOB -> C001's DOB must fail
      const wrongDob = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: {
          customerId: 'C002',
          name: 'Amara Perera',
          birthDate: '1985-04-12',
        },
      });
      await expectProblemDetails(wrongDob, 403, { expectedCode: 'matchFailed' });

      // Correct DOB for C002 succeeds
      const matchC002 = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: {
          customerId: 'C002',
          name: 'Amara Perera',
          birthDate: '1992-11-03',
        },
      });
      expect(matchC002.status()).toBe(201);
      const draft = (await matchC002.json()) as { requestId: string; revision: number };
      const initialOpVersion = matchC002.headers()['x-operation-version'];
      expect(initialOpVersion).toBeTruthy();

      // C002 profile reflects reviewedEmpty allergies & unknown conditions
      const c002ProfileRes = await ctx.get('/api/v1/customers/C002', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': draft.requestId,
        },
      });
      expect(c002ProfileRes.status()).toBe(200);
      const c002Profile = (await c002ProfileRes.json()) as {
        customerId: string;
        allergies: { status: string; entries: string[] };
        conditions: { status: string; entries: string[] };
      };
      expect(c002Profile.customerId).toBe('C002');
      expect(c002Profile.allergies.status).toBe('reviewedEmpty');
      expect(c002Profile.allergies.entries).toEqual([]);
      expect(c002Profile.conditions.status).toBe('unknown');
      expect(c002Profile.conditions.entries).toEqual([]);

      // Cannot read C001 using C002's bound request ID -> 404 notFound
      const crossCustomer = await ctx.get('/api/v1/customers/C001', {
        headers: {
          'X-Context-Version': String(counter.contextVersion),
          'X-Request-Id': draft.requestId,
        },
      });
      await expectProblemDetails(crossCustomer, 404, { expectedCode: 'notFound' });

      // Recheck with stale expectedRevision -> 409 staleRevision
      const staleRecheck = await ctx.post(`/api/v1/prescriptions/${draft.requestId}/verifications`, {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
          'X-Operation-Id': `kan54-stale-${Date.now()}`,
          'X-Operation-Version': initialOpVersion!,
        },
        data: {
          type: 'customerMatch',
          expectedRevision: 99,
          name: 'Amara Perera',
          birthDate: '1992-11-03',
        },
      });
      await expectProblemDetails(staleRecheck, 409, { expectedCode: 'staleRevision' });

      // Valid recheck on current revision -> 200 OK without creating a new request
      const validRecheck = await ctx.post(`/api/v1/prescriptions/${draft.requestId}/verifications`, {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
          'X-Operation-Id': `kan54-recheck-${Date.now()}`,
          'X-Operation-Version': initialOpVersion!,
        },
        data: {
          type: 'customerMatch',
          expectedRevision: draft.revision,
          name: 'Amara Perera',
          birthDate: '1992-11-03',
        },
      });
      expect(validRecheck.status()).toBe(200);
      const rechecked = (await validRecheck.json()) as { requestId: string; customerId: string };
      expect(rechecked.requestId).toBe(draft.requestId);
      expect(rechecked.customerId).toBe('C002');

      await logoutStaff(ctx, counter);
    } finally {
      await ctx.dispose();
    }
  });

  test('enforces rolling 5-attempts-per-minute limit per staff ID (6th returns 429 rateLimited with Retry-After)', async () => {
    const ctx = await createIsolatedApiContext();
    try {
      const signedIn = await signInStaff(ctx, 'S012', auth.password!);
      const counter = await selectWorkspace(ctx, signedIn, ['C12']);

      for (let i = 1; i <= 5; i++) {
        const res = await ctx.post('/api/v1/prescriptions', {
          headers: {
            Origin: env.apiOrigin,
            'X-CSRF-Token': counter.csrfToken,
            'X-Context-Version': String(counter.contextVersion),
          },
          data: {
            customerId: `C99${i}`,
            name: 'Synthetic Miss',
            birthDate: '1990-01-01',
          },
        });
        await expectProblemDetails(res, 403, { expectedCode: 'matchFailed' });
      }

      const limited = await ctx.post('/api/v1/prescriptions', {
        headers: {
          Origin: env.apiOrigin,
          'X-CSRF-Token': counter.csrfToken,
          'X-Context-Version': String(counter.contextVersion),
        },
        data: {
          customerId: 'C001',
          name: 'Amara Perera',
          birthDate: '1985-04-12',
        },
      });
      await expectProblemDetails(limited, 429, { expectedCode: 'rateLimited' });

      const retryAfter = Number(limited.headers()['retry-after']);
      expect(Number.isFinite(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);

      await logoutStaff(ctx, counter);
    } finally {
      await ctx.dispose();
    }
  });
});
