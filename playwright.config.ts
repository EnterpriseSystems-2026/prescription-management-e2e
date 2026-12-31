import { defineConfig, devices } from '@playwright/test';
import { getTestConfig } from './src/support/env';

const env = getTestConfig();

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.PMS_API_SUMMARY === '1' ? [['./scripts/api-summary.ts']] : [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    // Never disable TLS verification to make a check pass.
    // scripts/run-playwright.mjs passes the trusted local public certificate via NODE_EXTRA_CA_CERTS.
    ignoreHTTPSErrors: false,
    // Keep traces and screenshots off by default for API requests to avoid persisting auth cookies/tokens.
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'api',
      // Shared accounts replace sessions and sales change stock on this one schema.
      workers: 1,
      retries: 0,
      testDir: './tests/api',
      use: {
        baseURL: env.apiBaseUrl,
        extraHTTPHeaders: {
          Accept: 'application/json',
        },
      },
    },
    {
      name: 'web-chromium',
      testDir: './tests/web',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: env.webBaseUrl,
        // Isolated browser context per test (no shared storageState file across workers).
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        video: 'off',
      },
    },
  ],
});
