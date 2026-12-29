import { expect, type APIRequestContext, type APIResponse, request as playwrightRequest } from '@playwright/test';
import { getTestConfig } from './env';

export interface ProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  correlationId?: string;
  [key: string]: unknown;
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
 * Asserts the standard ASP.NET Core ProblemDetails contract used by prescription-management-api:
 * - Expected HTTP status
 * - Cache-Control: no-store
 * - application/problem+json content type
 * - Non-empty correlationId extension
 */
export async function expectProblemDetails(
  response: APIResponse,
  expectedStatus: number,
): Promise<ProblemDetails> {
  expect(response.status()).toBe(expectedStatus);

  const cacheControl = response.headers()['cache-control'] ?? '';
  expect(cacheControl.toLowerCase()).toContain('no-store');

  const contentType = response.headers()['content-type'] ?? '';
  expect(contentType.toLowerCase()).toContain('application/problem+json');

  const body = (await response.json()) as ProblemDetails;
  expect(body.status).toBe(expectedStatus);
  expect(typeof body.correlationId).toBe('string');
  expect((body.correlationId ?? '').trim().length).toBeGreaterThan(0);

  return body;
}
