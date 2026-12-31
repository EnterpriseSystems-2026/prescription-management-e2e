import { mkdirSync, writeFileSync } from 'node:fs';
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

// Do not include request steps, error messages, attachments or captured output.
export default class ApiSummary implements Reporter {
  private rows: string[] = [];
  private skipped = false;

  printsToStdio() { return true; }

  onTestEnd(test: TestCase, result: TestResult) {
    const name = test.title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    this.rows.push(`<li>${result.status} — ${name}</li>`);
    this.skipped ||= result.status === 'skipped';
    console.log(result.status, test.title);
  }

  onError() { console.error('Playwright runner error. Check the disposable environment.'); }

  async onEnd() {
    mkdirSync('playwright-report', { recursive: true });
    writeFileSync('playwright-report/index.html',
      `<!doctype html><meta charset="utf-8"><title>API checks</title><h1>API checks (${this.rows.length})</h1><ol>${this.rows.join('')}</ol>`);
    if ((process.env.CI && this.skipped) || !this.rows.length) return { status: 'failed' as const };
  }
}
