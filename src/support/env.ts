export interface TestConfig {
  readonly apiBaseUrl: string;
  readonly apiOrigin: string;
  readonly webBaseUrl: string;
  readonly runWebTests: boolean;
}

export interface AuthTestConfig {
  readonly password?: string;
  readonly validUser: string;
  readonly disabledUser: string;
  readonly noGrantUser: string;
  readonly unmappedUser: string;
}

function normalizeUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

export function getTestConfig(): TestConfig {
  const apiBaseUrl = normalizeUrl(process.env.PMS_API_BASE_URL ?? 'https://localhost:7100');
  const apiOrigin = normalizeUrl(process.env.PMS_API_ORIGIN ?? apiBaseUrl);
  const webBaseUrl = normalizeUrl(process.env.PMS_WEB_BASE_URL ?? 'http://localhost:3000');
  const runWebTests = (process.env.PMS_RUN_WEB_TESTS ?? '').toLowerCase() === 'true';

  return {
    apiBaseUrl,
    apiOrigin,
    webBaseUrl,
    runWebTests,
  };
}

export function getAuthTestConfig(): AuthTestConfig {
  const rawPassword = process.env.PMS_TEST_PASSWORD;
  return {
    password: rawPassword && rawPassword.length > 0 ? rawPassword : undefined,
    validUser: process.env.PMS_TEST_VALID_USER ?? 'S001',
    disabledUser: process.env.PMS_TEST_DISABLED_USER ?? 'S008',
    noGrantUser: process.env.PMS_TEST_NO_GRANT_USER ?? 'S010',
    unmappedUser: process.env.PMS_TEST_UNMAPPED_USER ?? 'MISSING',
  };
}
