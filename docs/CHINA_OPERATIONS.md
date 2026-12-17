# China operational expenses and customer orders

Both workflows are available to Admins from **China Import & Finance**, including when the shipment register is empty. The Partner role can continue reading its existing Global financial views. Those views include aggregate expense adjustments and exclude expense records, order records and customer invoice previews.

## Expenses and profit

Use **Operational Expenses** for additional incurred operating costs. Enter a title, expense date, LKR amount, category and responsibility. Select a default category or enter a custom category. The expense keeps its category text, links, payment history and allocation even when the catalog changes. A shipment link is optional.

The expense form supports a fully paid, partial or unpaid starting balance. Use **Record payment** to settle an existing expense. Each payment keeps its amount, date, method, transaction reference, notes and authenticated actor. **Void** removes the accrual and associated outstanding liability. Payments already made remain in cash-outflow reporting. **Restore** posts the accrual again under the same reference. A void or restore never records a refund.

Record supplier invoices, remittances, customs costs and landed costs through their established workflows. Enter the source document or cost reference on the operational expense when available. The operational and shipment ledgers check references case-insensitively and check matching descriptions and amounts for linked customs charges. Transactions with different descriptions and missing references require review by the operator. Expense transactions leave machine costs, gross quantities and the Local rental ledger untouched.

- Revenue and frozen cost of goods sold come from active Global sales. Gross profit is revenue less cost of goods sold.
- Net profit is gross profit less the full amount incurred on active operational expenses. Negative net profit remains visible. Profit margin is net profit divided by positive revenue.
- Expense dates and sale business dates determine the selected period in Asia/Colombo. Current and previous months, named months and years, custom inclusive dates and all time are available. An order contributes from its sale transaction date.
- **Paid against period expenses** describes the lifetime paid balance on expenses incurred in that period. **Expense payments made in period** groups cash outflow by actual payment date, including cash paid on subsequently voided expenses. **Outstanding** is the unpaid balance on active expenses.
- The estimated cash reserve uses opening capital, customer receipts, partner draws and actual expense payments. It is a ledger-based estimate.
- For shared or custom expenses, enter the verified percentages totaling 100%. The server saves those percentages and allocates to the nearest cent with the residual assigned to Global. Exclusive expenses debit the named partner. An unallocated expense reduces business net profit and stays outside both partner debits until responsibility is confirmed. Combined adjusted partner profit less unallocated expenses reconciles to net profit when existing sale shares reconcile to gross profit.

Period filters apply to sales and expenses together. Category, search, shipment, status and allocation filters select the expense register and its export. The printout identifies both the totals for filtered expense rows and the profit for the full business period. The CSV escapes quoted fields and neutralizes formula-prefixed text.

## Customer orders

1. Choose a registered Global customer or enter contact and address details directly. Add machine lines with quantities, prices, optional serials and warranty. The pending confirmation can be printed before approval. A pending order is a customer request with no inventory reservation or financial posting.
2. Open **Approve order**, check current warehouse availability, and enter the approval and sale dates and explicit payment status. Enter the actual dispatch date only once goods have dispatched. Use expected delivery date and delivery instructions for plans. The system records the authenticated approval timestamp separately.
3. Approval posts one linked Global sale per line and assigns one stable invoice number. The transaction aggregates repeated SKUs and uses the same sorted machine locks as standalone sales. If any line is unavailable, the entire approval rolls back. Warehouse availability is derived from gross inventory minus active sale quantities.
4. Use **Record payment** for later receipts. The system allocates the total paid across sale lines in integer cents using cumulative line revenue. Each allocation is the difference between consecutive cumulative payment shares, rounded down at each boundary. Linked line revenue, paid amounts and receivables sum to the order balances. Each line retains its own approved machine cost, exchange rate and ownership allocation.
5. Edit a pending order freely. For an approved order, use **Revise**. Quantity or SKU changes are checked against the net movement across the old and new lines. An unchanged line and SKU retain their frozen costing. Revisions below cash already received and changes to sale lines after dispatch require verified correction before posting.
6. Use **Delete** to archive pending orders. **Cancel** requires a reason. An unpaid, undispatched approved order cancels its linked sales and restores available units in the same transaction. Dispatched or paid orders require verified physical return or financial reversal handling before cancellation. The order workflow preserves receipts and refuses automatic cancellation of those orders.

The Global Sales Ledger displays the order number and consolidated invoice number on linked rows. Use **View order** to change linked sales through their parent. Generic sale mutation routes protect linked rows. Revenue, cost, receivables and stock derive from those sale rows. Invoice counts use distinct invoice numbers.

## Printing

The commercial invoice groups all lines under the stable order invoice number. Pending confirmations show **PENDING APPROVAL** and cancelled invoices show **CANCELLED**. Approved revisions and payments save an invoice snapshot, with prior revisions available in the Admin audit export. Customer and machine snapshots preserve the details used on issue. Preview from the order list, order details, or an Admin's linked sales ledger row, then choose **Print A4 / Save as PDF**.

The printed heading is **ANUJAYA ENTERPRISES**. New order invoices use the configured company and bank details and include delivery and warranty information. Internal unit cost and partner shares are omitted from customer-facing documents. Existing ownership records and commercial invoice conventions still apply.

## API and persistence

All routes in the table require Admin authentication. Mutation routes require a UUID v4 `Idempotency-Key`. Mutations against existing records require their current numeric `revision`. A stale revision or invalid lifecycle transition returns HTTP 409. Business updates, linked sales, invoice revisions, and audit entries commit together.

| Resource | Routes under `/api/global` |
| --- | --- |
| `china-operational-expenses` | GET and POST on the collection. GET, PUT and DELETE on `/:id`. GET `/summary`. POST `/:id/payments` and `/:id/restore`. DELETE voids the accrual. |
| `china-customer-orders` | GET and POST on the collection. GET, PUT and DELETE on `/:id`. GET `/summary` and `/:id/invoice`. POST `/:id/approve`, `/:id/revise`, `/:id/cancel` and `/:id/payments`. DELETE archives pending orders. |

List queries accept `start`, `end` and `search`. Expense lists also accept `category`, `shipmentId`, `paymentStatus`, `allocationScope` and `status`. Order lists also accept `orderStatus` and `customerId`. Expense summaries return selected dates, current month and all-time totals. Order summaries use the supplied list criteria.

`ChinaOperationalExpense` stores the operational accrual and payment ledger. `ChinaCustomerOrder` stores stable line IDs, lifecycle, snapshots and sale links. `ChinaInvoiceRevision` stores issued versions. Optional order references on `GlobalSale` preserve standalone compatibility. The Admin audit export includes all three new collections and transaction audit events.

See [Production deployment and rollback](PRODUCTION_DEPLOYMENT_AND_ROLLBACK.md) for index provisioning and rollback constraints.

