export interface TestConfig {
  readonly apiBaseUrl: string;
  readonly apiOrigin: string;
  readonly webBaseUrl: string;
  readonly runWebTests: boolean;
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
