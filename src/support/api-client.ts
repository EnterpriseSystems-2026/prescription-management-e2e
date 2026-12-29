import { expect, type APIRequestContext, type APIResponse, request as playwrightRequest } from '@playwright/test';
import { getTestConfig } from './env';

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
    expect(rawText).not.toContain(options.excludeSecret);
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
