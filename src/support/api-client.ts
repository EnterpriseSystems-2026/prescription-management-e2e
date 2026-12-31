import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type APIResponse, request as playwrightRequest } from '@playwright/test';
import { getTestConfig } from './env';

/**
 * Generates a 32-character lowercase hex GUID ("N" format) required by X-Operation-Id.
 */
export function newOperationId(): string {
  return randomUUID().replace(/-/g, '');
}

export interface ProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  correlationId?: string;
  [key: string]: unknown;
}

export interface CsrfResult {
  readonly token: string;
  readonly setCookies: string[];
}

/**
 * Creates a fresh, isolated Playwright APIRequestContext with strict TLS verification
 * so worker tests never share cookies, CSRF tokens, or session state.
 */
export async function createIsolatedApiContext(baseURL?: string): Promise<APIRequestContext> {
  const config = getTestConfig();
  return playwrightRequest.newContext({
    baseURL: baseURL ?? config.apiBaseUrl,
    ignoreHTTPSErrors: false,
    extraHTTPHeaders: {
      Accept: 'application/json',
    },
  });
}

/**
 * Fetches a fresh CSRF token and binds the antiforgery cookie to the given isolated context.
 */
export async function fetchCsrfToken(ctx: APIRequestContext): Promise<CsrfResult> {
  const response = await ctx.get('/api/v1/session/csrf');
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']?.toLowerCase()).toContain('no-store');

  const setCookies = response
    .headersArray()
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value);

  const body = (await response.json()) as { token?: string };
  expect(typeof body.token).toBe('string');
  expect((body.token ?? '').trim().length).toBeGreaterThan(0);

  return {
    token: body.token!,
    setCookies,
  };
}

/**
 * Extracts a single Set-Cookie header value by cookie name prefix (e.g. "__Host-pms").
 */
export function findSetCookie(response: APIResponse, cookieName: string): string | undefined {
  const prefix = `${cookieName}=`;
  return response
    .headersArray()
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value)
    .find((v) => v.startsWith(prefix));
}

/**
 * Asserts the standard ASP.NET Core ProblemDetails contract used by prescription-management-api:
 * - Expected HTTP status
 * - Cache-Control: no-store
 * - application/problem+json content type
 * - Non-empty correlationId extension
 */
export async function expectProblemDetails(
  response: APIResponse,
  expectedStatus: number,
  options?: { expectedCode?: string; excludeSecret?: string },
): Promise<ProblemDetails> {
  expect(response.status()).toBe(expectedStatus);

  const cacheControl = response.headers()['cache-control'] ?? '';
  expect(cacheControl.toLowerCase()).toContain('no-store');

  const contentType = response.headers()['content-type'] ?? '';
  expect(contentType.toLowerCase()).toContain('application/problem+json');

  const rawText = await response.text();
  if (options?.excludeSecret) {
    expect(rawText.includes(options.excludeSecret), 'Secret echoed in error response').toBe(false);
  }

  const body = JSON.parse(rawText) as ProblemDetails;
  expect(body.status).toBe(expectedStatus);
  expect(typeof body.correlationId).toBe('string');
  expect((body.correlationId ?? '').trim().length).toBeGreaterThan(0);

  if (options?.expectedCode) {
    expect(body.code).toBe(options.expectedCode);
  }

  return body;
}

export interface SignedInSession {
  readonly staffId: string;
  readonly contextVersion: number;
  readonly active: string[];
  readonly csrfToken: string;
  readonly sessionCookie: string;
}

/**
 * Signs in a synthetic staff member on an isolated APIRequestContext and refreshes CSRF proof.
 */
export async function signInStaff(
  ctx: APIRequestContext,
  username: string,
  password: string,
): Promise<SignedInSession> {
  const { apiOrigin } = getTestConfig();
  const preCsrf = await fetchCsrfToken(ctx);
  const loginRes = await ctx.post('/api/v1/session', {
    headers: { Origin: apiOrigin, 'X-CSRF-Token': preCsrf.token },
    data: { username, password },
  });
  expect(loginRes.status()).toBe(200);

  const sessionCookie = findSetCookie(loginRes, '__Host-pms');
  expect(sessionCookie).toBeDefined();

  const body = (await loginRes.json()) as {
    staffId: string;
    contextVersion: number;
    active: string[];
  };
  const postCsrf = await fetchCsrfToken(ctx);

  return {
    staffId: body.staffId,
    contextVersion: body.contextVersion,
    active: body.active,
    csrfToken: postCsrf.token,
    sessionCookie: sessionCookie!.split(';')[0],
  };
}

/**
 * Selects a workspace via PUT /api/v1/session/workspace, asserts 200 + rotated cookie,
 * and refreshes CSRF proof for subsequent state-changing requests.
 */
export async function selectWorkspace(
  ctx: APIRequestContext,
  current: SignedInSession,
  grantIds: string[],
): Promise<SignedInSession> {
  const { apiOrigin } = getTestConfig();
  const res = await ctx.put('/api/v1/session/workspace', {
    headers: {
      Origin: apiOrigin,
      'X-CSRF-Token': current.csrfToken,
      'X-Context-Version': String(current.contextVersion),
    },
    data: { grantIds },
  });
  expect(res.status()).toBe(200);

  const rotatedCookie = findSetCookie(res, '__Host-pms');
  expect(rotatedCookie).toBeDefined();

  const body = (await res.json()) as {
    staffId: string;
    contextVersion: number;
    active: string[];
  };
  expect(body.contextVersion).toBe(current.contextVersion + 1);
  expect(body.active).toEqual(grantIds);

  const refreshedCsrf = await fetchCsrfToken(ctx);
  return {
    staffId: body.staffId,
    contextVersion: body.contextVersion,
    active: body.active,
    csrfToken: refreshedCsrf.token,
    sessionCookie: rotatedCookie!.split(';')[0],
  };
}

export interface PrescriptionDraft {
  readonly requestId: string;
  readonly customerId: string;
  readonly storeId: string;
  readonly revision: number;
  readonly state: string;
  readonly line: { medicineId: string; units: number } | null;
  readonly next: string;
  readonly receipt: unknown;
}

export interface PrescriptionStepResult {
  readonly body: PrescriptionDraft;
  readonly opVersion: string;
}

/**
 * Opens a draft prescription via POST /api/v1/prescriptions and returns the body + X-Operation-Version.
 */
export async function openPrescription(
  ctx: APIRequestContext,
  session: SignedInSession,
  customer: { customerId: string; name: string; birthDate: string },
): Promise<PrescriptionStepResult> {
  const { apiOrigin } = getTestConfig();
  const res = await ctx.post('/api/v1/prescriptions', {
    headers: {
      Origin: apiOrigin,
      'X-CSRF-Token': session.csrfToken,
      'X-Context-Version': String(session.contextVersion),
    },
    data: customer,
  });
  expect(res.status()).toBe(201);
  const opVersion = res.headers()['x-operation-version'];
  expect(opVersion).toBeTruthy();
  const body = (await res.json()) as PrescriptionDraft;
  return { body, opVersion: opVersion! };
}

/**
 * Builds standard state-changing headers for Counter prescription writes (PATCH/verifications/confirm/reconcile/cancel).
 */
export function counterWriteHeaders(
  session: SignedInSession,
  opVersion: string,
  operationId: string = newOperationId(),
): Record<string, string> {
  const { apiOrigin } = getTestConfig();
  return {
    Origin: apiOrigin,
    'X-CSRF-Token': session.csrfToken,
    'X-Context-Version': String(session.contextVersion),
    'X-Operation-Id': operationId,
    'X-Operation-Version': opVersion,
  };
}

/**
 * Fetches the authoritative X-Operation-Version header for a non-completed prescription via GET /api/v1/prescriptions/{requestId}.
 */
export async function fetchOpVersion(
  ctx: APIRequestContext,
  session: SignedInSession,
  requestId: string,
): Promise<string> {
  const res = await ctx.get(`/api/v1/prescriptions/${requestId}`, {
    headers: { 'X-Context-Version': String(session.contextVersion) },
  });
  expect(res.status()).toBe(200);
  const opVersion = res.headers()['x-operation-version'];
  expect(opVersion).toBeTruthy();
  return opVersion!;
}

/**
 * Cleanly logs out an authenticated isolated context.
 */
export async function logoutStaff(ctx: APIRequestContext, session: SignedInSession): Promise<void> {
  const { apiOrigin } = getTestConfig();
  const res = await ctx.post('/api/v1/session/logout', {
    headers: {
      Origin: apiOrigin,
      'X-CSRF-Token': session.csrfToken,
    },
  });
  expect(res.status()).toBe(204);
}
