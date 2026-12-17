# Production deployment and rollback

Use Node 22 and a MongoDB replica set or sharded cluster with a writable primary and majority writes. Confirm unique indexes with `node server/scripts/checkIntegrityIndexes.js` before enabling application traffic. This script only reads topology and index metadata and counts duplicate groups. Review any missing index or duplicate result before creating indexes. Automatic model/index setup is disabled in the running application. For an approved missing index with zero duplicate groups, use the reported collection, key and index options with `db.getCollection(collection).createIndex(key, options)` in the approved database administration session. Confirm the backup and rerun the preflight after creating the index.

## Runtime environment

| Variable | Configuration |
| --- | --- |
| `MONGO_URI` | Set the rotated connection string with the intended database name through Render secret configuration. |
| `AUTH_TOKEN_SECRET` | Preserve a secured, stable application signing secret across instances. Rotation invalidates existing sessions. |
| `ADMIN_INITIAL_PASSWORD` | Bootstrap a new empty authentication collection only. Existing authentication records retain their passwords. |
| `PARTNER_ACCESS_PIN` | Set the authorized partner PIN in secret storage. Changing the PIN requires coordinating with users. |
| `CORS_ORIGINS` | Comma-separated exact origins for approved additional frontends, including staging. |
| `ENABLE_ALERT_CRON` | Set `false` for staging and on secondary backend instances. Set `true` on the designated scheduler if automatic alerts are in use. |
| `GMAIL_USER`, `GMAIL_PASS` | Configure rotated email credentials on the instance responsible for alerts. |
| `VITE_API_URL` | Build-time frontend API base URL. Use your staging backend in staging. An empty effective value uses the same-origin proxy. |
| `PORT`, `NODE_ENV` | Set the backend listener port and deployment environment. |

## Backup and deployment

1. Restrict access to the existing credential, rotate the exposed MongoDB and SMTP secrets and review historical Git and access logs. Coordinate repository history cleanup with the owner.
2. Take a managed Atlas snapshot or a consistent database archive during a write pause. Save the backup encrypted with restricted access. Record a checksum and restore the backup to an isolated cluster to verify indexes, collection counts and representative records. Handle the archive as customer and authentication data.
3. Run the read-only inventory and index preflights on the verified restore. Resolve duplicates and unsafe receipt mappings through the approved reconciliation procedure.
4. Run the regression commands in [REGRESSION_TEST_RESULTS.md](REGRESSION_TEST_RESULTS.md) before rollout. Build the SPA from `client/`. Use the paired API and SPA releases because new sale and receipt requests require an idempotency key and whole-array rentals require their record version.
5. Deploy in staging with isolated test fixtures and alerts disabled. Verify login for both roles, sale cancellation and restore, goods receipt, rental return and rollback, reports, readiness and recovery from an outage.
6. With owner approval, deploy the API and client together during a maintenance window. Use `/api/system/health` for process liveness and `/api/system/readiness` for MongoDB readiness. `/api/system/status` exposes the public availability flag and database type.
7. Review HTTP 503s, concurrency conflicts, rejected invalid requests and the Admin audit export after rollout. Keep the JSON files out of service configuration and scheduled jobs.

## China operations release

Use the full repository checkout for the API build. The API and Vite application share the pure reporting calculation in `client/src/utils/chinaFinance.js`. Deploy the matching API and client build in the same maintenance window. Missing China collections read as empty. The release requires no historical backfill or changes to existing stock or shipment records.

Run `node server/scripts/checkIntegrityIndexes.js` against the restored staging database first. Review duplicate groups and add approved indexes through the MongoDB administration session. Use the following model index definitions as the manifest. The partial invoice lifecycle is represented by a sparse unique index because pending orders have no invoice number.

| Collection | Unique indexes | Additional indexes |
| --- | --- | --- |
| `chinaoperationalexpenses` | `{ id: 1 }`, `{ expenseNo: 1 }` | `{ expenseDate: 1 }`, `{ category: 1 }`, `{ shipmentId: 1 }`, `{ status: 1, expenseDate: 1 }` |
| `chinacustomerorders` | `{ id: 1 }`, `{ orderNo: 1 }`, `{ invoiceNo: 1 }` with `sparse: true` on the invoice index | `{ orderDate: 1 }`, `{ customerId: 1 }`, `{ orderStatus: 1, orderDate: -1 }` |
| `chinainvoicerevisions` | `{ orderId: 1, revision: 1 }` | |
| `globalsales` | Existing `{ id: 1 }` | `{ sourceOrderId: 1 }` with `sparse: true` |

Rerun the preflight after creating indexes. Verify all three new workflows on an isolated transactional database using synthetic records. Confirm expense accrual versus cash outflow, order-link protections, mixed-SKU approval, ledger and invoice reconciliation, and authorized access by role. Confirm the shared expense ratios with the business when entering historical or first-time expenses.

## Spare parts release

Deploy the paired API and client. Use the existing transactional MongoDB primary and the application signing secret. Leave optional `SPARE_KOSGAMA_INITIAL_PIN` and `SPARE_AVISSAWELLA_INITIAL_PIN` unset when Local Admin will set the initial credentials. If using deployment secrets for temporary bootstrap, remove them after first-login setup. Review the existing secure restore and backup procedure before enabling the feature.

Provision indexes from `server/models/spareParts.js`. Run the existing read-only `server/scripts/checkIntegrityIndexes.js` against the restored staging database to verify the unique constraints.

| Collection | Indexes beyond MongoDB's default ID index |
| --- | --- |
| `spareparts` | Unique `id`, `sku`, sparse unique `barcode`, and `{ category: 1, brand: 1 }` |
| `sparepartstocks` | Unique `{ yard: 1, productId: 1 }` |
| `sparepartstockmovements` | Unique `id`, `{ productId: 1, yard: 1, createdAt: -1 }`, `{ yard: 1, businessDate: 1 }`, and `transactionId` |
| `sparepartinventoryevents` | Unique `id` |
| `sparepartsales` | Unique `id` and `billNo`, and `{ yard: 1, date: -1 }` |
| `sparepartsalereturns` | Unique `id`, `saleId`, and `{ yard: 1, postingDate: 1 }` |
| `sparepartyardsessions` and `sparepartauthattempts` | TTL index on `expiresAt` with `expireAfterSeconds: 0` |
| `sparepartyardauths` | Yard identity is the collection's built-in unique ID |

Verify both yard identities, the expiry indexes, the inventory reconciliation, and a test print in staging. The spare-parts release adds collections without requiring a historical backfill.

For rollback after transactional use, freeze spare-parts writes and retain the catalog, balances, receipt and movement history, sale returns, authentication records and their audit events together in the verified backup. Retain all POS bill numbers and transaction references. Resume the previous ERP with spare-parts access disabled if rolling back the paired release. Restore POS service only with a compatible version that preserves the existing ledger and valid operation keys. Keep the following China order protection during any rollback.

## Rollback

Temporarily stop business writes and preserve all records accepted after cutover. Take a fresh backup. Roll the frontend and backend forward to a corrected paired release or back to an owner-approved MongoDB-only release with documented compatibility for receipt lines, record versions and operation claims. The previous baseline contains automatic seeding and fallback behavior. Keep traffic paused if a safe paired rollback is unavailable. Preserve post-cutover transactions, receipt evidence and audit events before any targeted recovery. A restore over the current live database requires separate approval and a reviewed transaction replay plan.

After the first order approval, preserve `chinacustomerorders`, `chinainvoicerevisions`, linked `globalsales`, `chinaoperationalexpenses` and `integrityrecords` together. A compatible API must retain the guard against independent mutations of linked sales, the existing stock derivation and the ability to read issued invoice and payment records. If a previous release lacks those protections, leave writes paused and roll forward with a compatible fix or a tested backport. Confirm that protected linked sales, approved-order receivables, invoice numbers and expense totals reconcile before re-enabling writes. Do not delete linked sales or adjust gross stock as a rollback mechanism.
