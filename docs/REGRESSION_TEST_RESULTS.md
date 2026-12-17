# Regression test results

The multi-branch spare parts release extends this suite. See [Spare parts test results](SPARE_PARTS_TEST_RESULTS.md) for the latest run and browser artifacts.

Verified on 13 December 2026 on Windows with Node 22, a disposable MongoDB 8.0.12 loopback replica set, and headless Chromium. The suite creates its own database, builds indexes, stores synthetic fixtures, and stops its server and browser processes when finished.

| Check | Result |
| --- | --- |
| Lockfile installation | Offline `npm ci --ignore-scripts --no-audit` completed for the root, server and client in isolated directories. |
| Baseline reproduction | The original sale handler and warehouse calculation displayed 40 after one three-unit sale against gross stock of 46. The original store showed 46 from a simulated MongoDB read and 40 from its fallback fixture after disconnect. |
| Automated tests | 16 passed with no failures or skips. |
| API and analysis | Tested read-only endpoints and reconnect, sale edits and cancellations, overselling, receipt retries and rollback, catalog mapping, inconsistent legacy intake, finance mutations, rental concurrency, authorization, the index preflight and the read-only reconciliation CLI. |
| Browser | Chromium verified tab navigation, reload, the read-only warning and retained quantity during MongoDB disconnection, recovery, and rejection of an older inventory response that arrived after a new sale. |
| Backend process startup | The real server entry point started with an explicitly blank MongoDB URI. Liveness returned 200 and readiness returned 503. |
| Workbook safety | Repeated checksum preserved the simulated live document. A conflicting checksum was refused, and the apply command required explicit approval and backup parameters before any connection. |
| Frontend lint and build | Lint exited successfully with warnings. Vite completed the build and reported the existing large-bundle advisory. |
| Repository integrity | Diff whitespace check passed. The workbook, baseline seed source, JSON persistence snapshot and scratch evidence files were unchanged. |

## Reproduce the isolated checks

Install dependencies using the root, server and client lockfiles. Supply paths to a local MongoDB binary and Chromium executable. The tests do not require your MongoDB connection string. The same-origin Vite build points the browser at the in-process ERP test API.

```powershell
npm.cmd run lint --prefix client
$env:VITE_API_URL = ' '
npm.cmd run build --prefix client
$env:ERP_TEST_MONGOD = 'C:/tools/mongodb/bin/mongod.exe'
$env:ERP_TEST_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
npm.cmd test --prefix server
```

With no test MongoDB executable, the runner skips replica-set cases and runs its database-independent checks. With no Chromium executable, the browser case is skipped. SMTP delivery, production data reconciliation, a production import apply, manual print layout checks across every report, and production deployment remain unverified. No live customer data was used in testing.
