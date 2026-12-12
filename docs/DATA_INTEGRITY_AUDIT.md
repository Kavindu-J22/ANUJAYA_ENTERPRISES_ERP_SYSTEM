# Data integrity audit

The code originally changed the source of business data when MongoDB disconnected. A second, independent defect could show 40 units from an opening balance of 46 after a three-unit sale. The incident remains unconfirmed on the client database. Both mechanisms were verified in the application code. The MongoDB, UI, receipt and rental regression cases use synthetic data.

| Verified defect | Relevant code and correction |
| --- | --- |
| Availability depended on connection state | `server/data/store.js` previously selected MongoDB or the JSON store per operation. The API now returns HTTP 503 on datastore loss. The client retains and labels its last successful snapshot and refreshes from MongoDB after recovery. |
| Connection events recreated inventory and clients | `seedMongoIfEmpty` ran on the Mongoose connected event. Automatic inventory seeding and the production baseline reset were removed. Config reads now return defaults without creating records. |
| A Global sale reduced both the React baseline and derived availability | `client/src/App.jsx` previously reduced `stock` and `initialStock` in `handleSaveGlobalSale`. The dashboard, warehouse, sales form and inventory export now use the same stock derivation. Sale mutations lock the relevant SKU and update the ledger transactionally. |
| Receipts could partially update stock and match a different SKU by name | `server/services/chinaInventory.js` validates requested item IDs and quantities, derives the SKU from the stored shipment item and atomically commits intake, warehouse updates and audit events. |
| The workbook importer replaced items during re-import | `buildShipmentDocument` and the import CLI now preserve an existing shipment on the same checksum, report conflicts and require explicit apply and a backup for a new record. |
| Local rental availability used substrings and hid archived allocations | `server/services/localInventory.js` uses stable yard links or unambiguous legacy identities and includes archived customers' active rentals. Yard display and edit preserve zero. |
| Whole-array updates could lose concurrent writes | Shipment ledgers now write within transactions. Customer rental and sourcing partner array updates require a version. The API returns a conflict for a stale version. Company Settings writes both config collections in a transaction. |
| Yard utilization counted models as physical units | The utilization report now uses the same unit totals as the yard master. |
| The invoice could invent a partial payment and dashboards compared different months | The Global invoice, ledger and dashboard share sale amounts. The local monthly dashboard uses expense dates for the selected period. |
| Browsing the customer and payment months overwrote the shared billing month | Viewing filters now stay in the browser. The explicit new billing cycle operation remains a configuration change. |
| Intermediary name substrings could count a transaction against more than one account | Both China settlement modes and the detail ledger use a stable intermediary ID or unambiguous exact legacy name. |
| The expense schema discarded the date entered in the UI | `server/models/LocalExpense.js` now persists the date. Legacy records continue to use the existing date fallback in reports. |
| Sensitive configuration was checked in | The hardcoded database URI was removed. Tracked secrets and old embedded prototype PINs and sync URLs were removed. Database and SMTP owners must rotate credentials and review logs and repository history. |

## System and data paths

- The React/Vite client calls an Express API on Render. Vercel routes `/api` to that backend. The root HTML files are archived prototypes with legacy sync disabled. The root Vercel build now publishes `client/dist`.
- Global Machine, Sale, Client, Disbursement and Config records drive the executive dashboard, sales and invoices, apparel clients and partner settlement. Sale records carry historical cost and exchange-rate snapshots and may carry China shipment ownership references.
- China Shipment documents hold ordered, shipped and received item quantities, partner agreements, funding receipts, supplier payments, intermediary advances, customs expenses, physical receipts and review flags. Read paths compute summaries without writes. Financial ledger routes modify their own arrays.
- Local Machine, Customer and embedded Rental records drive yard stock, customer management, delivery and return workflows. Payments, expenses, Rental and Sourcing Partner ledgers and config feed the local dashboard, alerts and reports.
- AdminAuth stores authentication state. AlertLog records delivery attempts. The new IntegrityRecord collection stores operation claims and inventory events. The old JSON and workbook are retained as evidence and the running API does not load the snapshot.

## Production evidence still needed

- Establish the exact timestamp, user session, affected SKU or shipment item and page for the 46-to-40 report. Compare MongoDB records, Render outage and restart logs and authorized event history around that time.
- Review fallback-only records, historical unmatched SKUs, received totals with missing receipt line quantities, duplicate source references and legacy rentals where identity cannot be established. The reconciliation report flags these cases.
- Validate the production ownership allocation snapshots, reports by period, email delivery and deployment environment with authorized staging or production evidence. External email delivery was excluded from the isolated verification.

## Changed files

- `.env`
- `.gitignore`
- `client/src/App.jsx`
- `client/src/components/common/Navbar.jsx`
- `client/src/components/global/ChinaImport/ChinaCustomsExpensesTab.jsx`
- `client/src/components/global/ChinaImport/ChinaImportModule.jsx`
- `client/src/components/global/ChinaImport/ChinaIntermediariesTab.jsx`
- `client/src/components/global/ChinaImport/ChinaInventoryIntakeTab.jsx`
- `client/src/components/global/ChinaImport/ChinaShipmentItemsTab.jsx`
- `client/src/components/global/ChinaImport/ChinaSupplierPaymentsTab.jsx`
- `client/src/components/global/ChinaImport/NewShipmentModal.jsx`
- `client/src/components/global/ChinaImport/RecordCustomsExpenseModal.jsx`
- `client/src/components/global/ChinaImport/RecordSupplierPaymentModal.jsx`
- `client/src/components/global/GlobalClientModal.jsx`
- `client/src/components/global/GlobalDashboard.jsx`
- `client/src/components/global/GlobalDisburseModal.jsx`
- `client/src/components/global/GlobalMachineModal.jsx`
- `client/src/components/global/GlobalMachineryMaster.jsx`
- `client/src/components/global/GlobalSaleModal.jsx`
- `client/src/components/global/GlobalSalesLedger.jsx`
- `client/src/components/global/GlobalTaxInvoiceModal.jsx`
- `client/src/components/local/LocalCustomerDirectory.jsx`
- `client/src/components/local/LocalDocumentsModal.jsx`
- `client/src/components/local/LocalMachineryMaster.jsx`
- `client/src/components/local/LocalPaymentModal.jsx`
- `client/src/components/local/LocalReportsAnalytics.jsx`
- `client/src/components/local/LocalYardMachineModal.jsx`
- `client/src/services/api.js`
- `client/src/utils/inventory.js`
- `client/src/utils/saleAmounts.js`
- `docs/DATA_INTEGRITY_AUDIT.md`
- `docs/INVENTORY_ACCOUNTING_RULES.md`
- `docs/PRODUCTION_DATA_RECONCILIATION.md`
- `docs/PRODUCTION_DEPLOYMENT_AND_ROLLBACK.md`
- `docs/REGRESSION_TEST_RESULTS.md`
- `index.html`
- `server/.env.example`
- `server/config/db.js`
- `server/data/store.js`
- `server/models/ChinaShipment.js`
- `server/models/GlobalMachine.js`
- `server/models/LocalCustomer.js`
- `server/models/LocalExpense.js`
- `server/package.json`
- `server/routes/api.js`
- `server/scripts/checkIntegrityIndexes.js`
- `server/scripts/importChinaShipmentSettlement.js`
- `server/scripts/reconcileInventory.js`
- `server/server.js`
- `server/services/alertService.js`
- `server/services/authService.js`
- `server/services/chinaImportService.js`
- `server/services/chinaInventory.js`
- `server/services/chinaWorkbookImporter.js`
- `server/services/cronJob.js`
- `server/services/globalInventory.js`
- `server/services/integrity.js`
- `server/services/localInventory.js`
- `server/test-support/chromiumSmoke.js`
- `server/test/integrity.test.js`
- `system.html`
- `vercel.json`
