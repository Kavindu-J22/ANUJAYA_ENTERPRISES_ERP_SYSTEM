# China operations validation

The checks use synthetic records on a disposable MongoDB replica set bound to loopback. The test runner removes any inherited MongoDB URI, creates a randomly named database, provisions indexes and supplies a loopback URI to the isolated server startup check. Chromium runs against the same test server.

## Results

Verified on Windows on 17 December 2026 with Node 22.21.0, MongoDB 8.0.12 and headless Chromium.

| Check | Result |
| --- | --- |
| Baseline | 16 passed before changes, including the original Chromium inventory regression. |
| Final suite | 23 passed, 0 failed, 0 skipped. |
| Lockfiles | Offline installs succeeded for the root, server and client in separate test directories. |
| Server entry point | Started with a verified loopback replica-set URI. Readiness returned 200 and authenticated reads found the posted order and persisted expenses. |
| Chromium | Passed the order and expense workflows, filtered CSV export, legacy invoice and China statement branding, partner settlement branding, and the existing inventory outage and recovery scenario. Chromium printed a 48-line invoice across three A4 pages. |
| Client lint and build | Lint and production build exited successfully. Lint reported warnings, and Vite reported the bundle-size advisory. The project has no separate client test script. |
| Diff | Whitespace check passed. |

The output screenshots and PDF use synthetic business records. Deployment, production index provisioning and physical printer checks remain outside this verification.

## Reproduction

Use the existing root, server and client lockfiles. Build the same-origin client before the browser suite.

```powershell
npm.cmd ci
npm.cmd ci --prefix server
npm.cmd ci --prefix client
npm.cmd run lint --prefix client
$env:VITE_API_URL = ' '
npm.cmd run build --prefix client
$env:ERP_TEST_MONGOD = 'C:/tools/mongodb/bin/mongod.exe'
$env:ERP_TEST_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:ERP_TEST_ARTIFACTS = (Join-Path (Get-Location) '.erp-test/china-artifacts')
npm.cmd test --prefix server
git diff --check
```

The Chromium checks require a local Chromium executable and a built client. Browser screenshots and a multipage PDF are saved only when `ERP_TEST_ARTIFACTS` is set.

## Coverage

| Area | Executed scenarios |
| --- | --- |
| Operating expenses | Creation and repeated request, concurrent edits, change in expense date, current and custom month effects, all-time totals, unpaid and settled expenses, paid cash flow by payment date, void and restore, negative net profit, responsibility allocations, duplicate customs and supplier costs, refresh and restart, and unchanged stock and Local expenses. |
| Customer orders | Multi-item pending create, edit, archive and preview; duplicate approvals; repeated SKU validation; insufficient stock across multiple lines; failed second sale insert and transactional rollback; competition with standalone sales; paid, credit and partial payments; cent allocation and retries; frozen cost and ownership; approved revisions increasing and decreasing stock or switching SKU; cancellation eligibility; replay; and protected linked sales. |
| Financial reconciliation | LKR 1,500,000 revenue less LKR 1,000,000 cost and LKR 100,000 expense produces LKR 400,000 net profit. A separate approved order produces LKR 1,000,000 revenue, LKR 700,000 cost and LKR 250,000 net profit after LKR 50,000 operational expenses. Partner-adjusted profit and linked receivables reconcile. |
| Browser and print | Browser creation and approval, filtered expense report and CSV including formula-safe text, pending confirmation, consolidated invoice from the order and linked sales ledger, and A4 PDF generation with 48 lines. |
| Existing workflows | Original Global and Local inventory, receipt and workbook integrity, authorization and company settings, finance, outage recovery, read-only preflights and the 46-unit stock regression. |

## Source files

| Area | Added | Modified |
| --- | --- | --- |
| Client application and API | — | `client/src/App.jsx`, `client/src/services/api.js` |
| Client calculations | `client/src/utils/chinaFinance.js` | `client/src/utils/saleAmounts.js` |
| China screens in `client/src/components/global/ChinaImport` | `ChinaCustomerOrdersTab.jsx`, `ChinaOperationalExpensesTab.jsx`, `ChinaProfitReport.jsx`, `ChinaOperationControls.jsx`, `chinaOperationState.js` | `ChinaImportModule.jsx`, `ChinaPrintableReportModal.jsx` |
| Global screens in `client/src/components/global` | — | `GlobalApparelClients.jsx`, `GlobalDashboard.jsx`, `GlobalPartnerSettlement.jsx`, `GlobalSalesLedger.jsx`, `GlobalTaxInvoiceModal.jsx` |
| MongoDB models in `server/models` | `ChinaCustomerOrder.js`, `ChinaInvoiceRevision.js`, `ChinaOperationalExpense.js`, `chinaPayment.js` | `GlobalSale.js` |
| API, store and services | `server/routes/chinaOperations.js`, `server/services/chinaCustomerOrders.js`, `server/services/chinaOperationalExpenses.js`, `server/services/chinaTransactions.js` | `server/routes/api.js`, `server/data/store.js`, `server/services/globalInventory.js`, `server/services/integrity.js` |
| Verification | — | `server/scripts/checkIntegrityIndexes.js`, `server/test/integrity.test.js` |
| Documentation | `docs/CHINA_OPERATIONS.md`, `docs/NEW_FEATURE_TEST_RESULTS.md` | `docs/PRODUCTION_DEPLOYMENT_AND_ROLLBACK.md` |

