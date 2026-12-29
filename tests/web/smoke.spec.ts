import { expect, test } from '@playwright/test';
import { getTestConfig } from '../../src/support/env';

const { runWebTests } = getTestConfig();

test.describe('Web baseline Chromium smoke (KAN-90 — enabled once KAN-88 is running)', () => {
  test.skip(!runWebTests, 'Set PMS_RUN_WEB_TESTS=true once prescription-management-web (KAN-88) is running.');

  test('loads the web baseline in an isolated Chromium context without uncaught page errors', async ({ page }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    const response = await page.goto('/', { waitUntil: 'domcontentloaded' });
    expect(response).not.toBeNull();
    expect(response?.status()).toBeLessThan(400);
    expect(pageErrors).toEqual([]);
  });
});
