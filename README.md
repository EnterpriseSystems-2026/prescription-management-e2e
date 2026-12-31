# Prescription Management System | Playwright API & E2E Tests

**COMP70047 Enterprise Systems** · MSc group project

TypeScript Playwright test suite for the Drugs 4U Prescription Management System.

- **Phase 1 (active — `api` project):** Exercises the live ASP.NET Core Web API (`https://localhost:7100`) using Playwright's `APIRequestContext` across all backend API stories (`KAN-46` auth/sessions, `KAN-50` four-role access matrix, `KAN-54` customer verification, `KAN-58` stock reconciliation, `KAN-62` medication history, `KAN-66` product ID verification/edits/cancel, `KAN-70` atomic supply confirmation/recovery/reconcile, `KAN-74` protected audit review, `KAN-78` stock warning boundaries, `KAN-82` prescription reporting, plus `KAN-90` host contracts and isolated contexts).
- **Phase 2 (ready — `web-chromium` project):** Isolated Chromium browser tests targeting `prescription-management-web` (`http://localhost:3000`) once the Next.js baseline (`KAN-88`) is running.

## Prerequisites

- **Node.js 24.24.0 LTS** and **npm 11.x** (verified in `KAN-85`)
- **Trusted local HTTPS dev certificate** for the API (`dotnet dev-certs https --check --trust`)
- Never disable TLS verification (`ignoreHTTPSErrors` stays `false`). On Windows, `scripts/run-playwright.mjs` reads the trusted public `CN=localhost` certificate from `Cert:\CurrentUser\Root` (no private key) into a temporary file passed via `NODE_EXTRA_CA_CERTS` and cleans it up on exit. On Linux/macOS or CI, set `NODE_EXTRA_CA_CERTS` to the runner's public CA/dev certificate PEM.

## Setup (Windows PowerShell)

Use `npm.cmd` in PowerShell when script execution policy is restricted:

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd run test:list
```

To install the pinned Chromium binary for browser runs (`web-chromium` project):

```powershell
npm.cmd run install:browsers
```

On Linux CI runners, install OS browser dependencies alongside Chromium:

```bash
npx playwright install --with-deps chromium
```

## Running Tests

### 1. API tests (against the running local API)

Start `prescription-management-api` in a separate terminal:

```powershell
dotnet run --project src/PrescriptionManagement.Api -c Release --no-build --launch-profile Development
```

Then run the Playwright API suite:

```powershell
npm.cmd run test:api
```

### 2. Live Cloud API smoke check (Render Free + Aiven MySQL 8.4.13)

The live free-tier backend is hosted at `https://prescription-management-api.onrender.com` (Render Free Docker + Aiven MySQL 8.4.13 `pms_demo` with TLS `VerifyCA`). Run non-mutating API specs against it with `--workers=1 --timeout=90000` (to stay within Render Free's 0.1 CPU and 30/min per-IP login throttle while preserving `pms_demo` stock balances):

```powershell
$env:PMS_API_BASE_URL = "https://prescription-management-api.onrender.com"
$env:PMS_API_ORIGIN   = "https://prescription-management-api.onrender.com"
$env:PMS_TEST_PASSWORD = "<demo-staff-password>"
npx.cmd playwright test --project=api --workers=1 --timeout=90000 tests/api/auth-sessions.spec.ts tests/api/role-access-matrix.spec.ts tests/api/stock-reconciliation.spec.ts tests/api/audit-review.spec.ts
```

### 3. Web Chromium tests (Next Step — once `KAN-88` is running)

Once `prescription-management-web` (`KAN-88`) is built and deployed on Cloudflare Workers Free (reverse-proxying `/api/v1/*` to Render with `x-operation-id`, `x-operation-version`, and `x-audit-cursor` forwarded), enable browser E2E checks:

```powershell
$env:PMS_RUN_WEB_TESTS = "true"
npm.cmd run test:web
```

### Configuration

Copy `.env.example` to `.env.local` (git-ignored) or set environment variables directly:

| Variable | Default | Purpose |
|---|---|---|
| `PMS_API_BASE_URL` | `https://localhost:7100` | Target backend API base URL |
| `PMS_API_ORIGIN` | Same as `PMS_API_BASE_URL` | Trusted `Origin` header for state-changing requests |
| `PMS_TEST_PASSWORD` | *(unset)* | Enables `KAN-46` authenticated API tests against a disposable seeded MySQL 8.4 schema (never use `pms_dev`) |
| `PMS_WEB_BASE_URL` | `http://localhost:3000` | Target frontend base URL |
| `PMS_RUN_WEB_TESTS` | `false` | Enables `tests/web` Chromium smoke tests |

## Isolation & Report Hygiene

- **No shared session state:** Workers never share `storageState` files, cookies, or CSRF tokens.
- **Synthetic data only:** Never use real customer or staff details, production credentials, or `pms_dev` destructive resets.
- **Sanitised artifacts:** `playwright-report/` and `test-results/` are excluded from Git. Use `npm run test:api` for the same title-and-outcome summary locally as in CI. Open `playwright-report/index.html` directly. Traces, screenshots and video are off for API tests. Keep raw diagnostics private.

## CI (GitHub Actions)

[.github/workflows/playwright-api-ci.yml](.github/workflows/playwright-api-ci.yml) runs on pull requests and pushes to `dev`/`main`:
- Pins .NET `10.0.405` and Node `24.24.0`
- Generates a runner-specific HTTPS dev certificate and verifies TLS with `NODE_EXTRA_CA_CERTS` (never disabling TLS verification)
- Builds `EnterpriseSystems-2026/prescription-management-api` (`--locked-mode`, `-warnaserror`) and runs `npm ci`, `npm run typecheck`, `npm run test:list`, and `npm run test:api`
- Runs the API project with one worker and no retries per fresh schema to prevent session replacement and stock races. Each test creates isolated HTTPS contexts. Uploads only an allowlisted HTML summary of test names and outcomes as a workflow artifact (14-day retention)

[Project documentation and diagrams](https://github.com/EnterpriseSystems-2026/prescription-management-docs/tree/dev) · [Backend API](https://github.com/EnterpriseSystems-2026/prescription-management-api) · [Testing Strategy](https://github.com/EnterpriseSystems-2026/prescription-management-docs/blob/dev/04-testing/Testing-Strategy.md) · [Organisation overview](https://github.com/EnterpriseSystems-2026)
