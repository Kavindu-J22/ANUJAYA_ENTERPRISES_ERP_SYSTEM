# Production data reconciliation

Run against a point-in-time restored database with read-only credentials where possible. Supply `MONGO_URI` through the environment and write reports to an access-controlled directory. Redact report identifiers before sharing them outside the incident team.

```powershell
node server/scripts/checkIntegrityIndexes.js
node server/scripts/reconcileInventory.js --output "D:/restricted/erp-reconciliation.json"
node server/scripts/reconcileInventory.js --snapshot "D:/restricted/fallback-evidence.json" --output "D:/restricted/erp-with-evidence.json"
```

The report contains gross balances, recorded sales and cancellations, documented receipt totals, active rentals, returns, expected availability, displayed availability and identifier conflicts. `verified` contains structural discrepancies. `suspected` contains evidence differences. `manualReview` contains unattributed receipt lines or unlinked rentals. Track the source and capture date of optional fallback snapshots. Historical workbook quantities are evidence about purchasing and settlement.

## Workbook safety

```powershell
node server/scripts/importChinaShipmentSettlement.js --file "D:/restricted/source.xlsx"
node server/scripts/importChinaShipmentSettlement.js --file "D:/restricted/source.xlsx" --compare-database
```

The first command parses the workbook offline. The second compares it to a configured database. Approved apply requires `--apply --confirm-approval --backup-archive "<verified archive>" --backup-sha256 "<expected SHA-256>"`. The archive must be taken and verified separately. Apply creates a historical shipment only when the target shipment is absent. A matching checksum leaves existing items, financial records, receipts and metadata intact. A differing workbook for an existing shipment or multiple identity matches requires review. The importer never posts warehouse stock.

## Review and correction

For each candidate discrepancy, compare order documents, physical counts, intake confirmations, sales invoices and rental serials with the production export. Confirm whether warehouse gross stock already includes the historical receipt before approving further intake. Distinguish a difference in availability from a missing physical unit or an incomplete log entry.

Prepare a record-level change manifest with the entity ID, source evidence, previous value and version, proposed change, reason and approving operator. Dry-run it against the restored backup. Require a version or expected-old-value condition, an idempotency key and a movement audit record for any owner-approved apply. Preserve a backup and keep a preimage of every changed record. If reversal is needed, verify the current version and post a compensating change that preserves legitimate subsequent transactions. No correction manifest can be derived from the observed six-unit difference alone. This repository contains a read-only reporting tool, and no production correction was applied.
