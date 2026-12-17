# Spare parts verification

The backend suite uses a disposable loopback MongoDB replica set. It generates synthetic products, credentials, transactions and customer data. The test runner clears any inherited MongoDB URI before startup.

## Results

Verified on Windows with Node 22.21.0, MongoDB 8.0.12, and headless Chromium.

| Check | Result |
| --- | --- |
| Baseline | All 23 existing tests passed before the spare parts changes. |
| Final suite | 30 passed, 0 failed, 0 skipped. |
| Lockfiles | Offline installs succeeded for the root, server and client in isolated directories. |
| Restart and outage | The production server entry point read the posted sale and recognized the existing yard credentials on the disposable replica set. Checkout returned 503 while disconnected. |
| Browser | Both yard logins, Admin logout and cashier isolation, barcode checkout, both bill sizes, and the Global shared Admin password change passed. The next Local Admin sign-in accepted the new shared password. |
| Build and lint | Production build and lint passed with bundle-size and lint warnings. The client package has no standalone test script. |
| Diff | Whitespace check passed. |

The browser artifacts are under `.erp-test/spare-final-artifacts`. Printer-specific feed and cut settings, production indexes and production credential provisioning were outside the isolated verification.

## Run the checks

```powershell
npm.cmd ci
npm.cmd ci --prefix server
npm.cmd ci --prefix client
npm.cmd run lint --prefix client
$env:VITE_API_URL=' '
npm.cmd run build --prefix client
$env:ERP_TEST_MONGOD='C:/tools/mongodb/bin/mongod.exe'
$env:ERP_TEST_CHROMIUM='C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:ERP_TEST_SPARE_ARTIFACTS=(Join-Path (Get-Location) '.erp-test/spare-final-artifacts')
npm.cmd test --prefix server
git diff --check
```

The existing Chromium regressions and new POS workflow both use the local build. The POS workflow captures the Admin inventory, yard accounts, cart and receipt, then generates browser PDFs for both paper sizes.

## Coverage

- Default, odd and manual opening allocations, restocking, stock receipts and transfer value, stale product revisions, archived product history, and rollback when a movement fails.
- Separate credential bootstrap, required first change, yard and role authorization, Admin reset, selective revocation, invalid credentials, database-backed rate limits, and persistence across reconnect.
- Multi-line checkout, frozen authoritative prices, cash and card payments, change, idempotency, last-unit concurrency and yard separation.
- Partial returns, voids, sellable restoration, damaged items, actual refunds, correction retries, movement reconciliation, and credential-free audit exports.
- Weighted-average cost, historical margin, 5% applied per positive yard month, loss months, combined results, and partial-period estimates.
- Legacy ERP inventory integrity, China order and expense workflows, Local rental operations, authorization and print regressions.

## Source layout

The client adds modules under `client/src/components/spareParts`. The App, LoginModal, CompanySettings, HTTP service, and print styles integrate them into the existing ERP. The server adds MongoDB models in `server/models/spareParts.js`, routes in `server/routes/spareParts.js`, and separate inventory, sales and authentication services. The existing route guard, audit export, index preflight and test suite cover the new workflows.

