import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cliPath = resolve(import.meta.dirname, '..', 'node_modules', '@playwright', 'test', 'cli.js');
const apiBaseUrl = process.env.PMS_API_BASE_URL ?? 'https://localhost:7100';
const isLocalHttps = /^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(apiBaseUrl);

const env = { ...process.env };
if (process.argv.includes('--project=api') && !process.argv.includes('--list')) {
  env.PMS_API_SUMMARY = '1';
}
let tempCertDir = null;

/**
 * On Windows, `dotnet dev-certs https --trust` places the self-signed localhost public certificate
 * in `Cert:\CurrentUser\Root`. Node.js trusts it cleanly when passed via `NODE_EXTRA_CA_CERTS`,
 * keeping full TLS verification (`ignoreHTTPSErrors: false`) enabled without touching private keys.
 */
if (!env.NODE_EXTRA_CA_CERTS && process.platform === 'win32' && isLocalHttps) {
  try {
    const psScript = [
      "$cert = Get-ChildItem Cert:\\CurrentUser\\Root | Where-Object {",
      "  $_.Subject -eq 'CN=localhost' -and",
      '  $_.NotAfter -gt (Get-Date) -and',
      "  ($_.Extensions | Where-Object { $_.Oid.Value -eq '1.3.6.1.4.1.311.84.1.1' })",
      '} | Sort-Object NotAfter -Descending | Select-Object -First 1',
      'if ($cert) {',
      "  '-----BEGIN CERTIFICATE-----'",
      '  [Convert]::ToBase64String($cert.RawData, [Base64FormattingOptions]::InsertLineBreaks)',
      "  '-----END CERTIFICATE-----'",
      '}',
    ].join('\n');

    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const pemBundle = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();

    if (pemBundle.includes('BEGIN CERTIFICATE')) {
      tempCertDir = mkdtempSync(join(tmpdir(), 'pms-e2e-ca-'));
      const certPath = join(tempCertDir, 'localhost-dev-public.pem');
      writeFileSync(certPath, `${pemBundle}\n`, 'utf8');
      env.NODE_EXTRA_CA_CERTS = certPath;
    }
  } catch {
    // Fall through to standard Node TLS verification; user can set NODE_EXTRA_CA_CERTS explicitly.
  }
}

function cleanup() {
  if (tempCertDir) {
    rmSync(tempCertDir, { recursive: true, force: true });
    tempCertDir = null;
  }
}

const child = spawn(process.execPath, [cliPath, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
});

child.on('exit', (code, signal) => {
  cleanup();
  if (signal) {
    process.kill(process.pid, signal);
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  cleanup();
  console.error(err);
  process.exit(1);
});
