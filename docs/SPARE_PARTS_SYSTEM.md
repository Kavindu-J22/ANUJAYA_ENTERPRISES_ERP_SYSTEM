# Multi-branch spare parts and POS

## Local administration

Open **Local ERP → Spare Parts Inventory**. The central catalog holds the SKU, optional barcode, category, purchasing and selling prices, and supplier details. A separate MongoDB stock balance holds each product and yard combination. Combined quantity is the sum of those balances. Search matches names, codes, barcodes, brands, models and categories. The selected inventory can be printed or exported.

- A stock receipt defaults to an even split. Kosgama receives the extra unit when the quantity is odd. An override must add up exactly to the receipt quantity. Only incoming units are allocated.
- Transfers carry value from the source to the destination. Both legs share a transaction reference.
- Adjustments require a reason. Positive adjustments require a verified unit cost. Negative adjustments reduce quantity and inventory value and appear as a separate loss at cost.
- Archiving stops further sales of a product and retains its stock and history. Edit the product status to reactivate it.
- **History** lists movements. **Reconcile stock** compares each balance against its quantity and cost movements without making a correction.

## Yard accounts and sign-in

Choose **Spare Parts** on the login page, select **Kosgama Yard** or **Avissawella Yard**, and sign in. Each account uses bcrypt, a yard-bound signed token, a revocable server session, and a database-backed shared attempt limit. Provisional sessions expire after 10 minutes and allow credential setup only. A normal session expires after 12 hours. Use a nonsequential PIN of at least six digits or a password that meets the existing strength policy.

In **Local ERP → Company Settings → Spare Parts Login Management**, an Admin can set a credential, revoke the selected yard's sessions, and enable or disable its access after confirming the shared Admin password. Each change affects only the selected yard. Initial credentials can also be supplied through deployment secrets. After an account exists, its stored credential takes precedence over its bootstrap secret.

The Global and Local Admin portals share their existing administrator account. **Global ERP → Company Settings → Security & Password Management** changes that same password and invalidates existing Admin sessions. Partner sign-in continues through Global ERP.

Cashier requests use a dedicated yard authorization guard. The verified session determines the location for inventory, sales, reports and bill lookup. The legacy route guard accepts the existing Admin and Partner roles. Cashier responses omit supplier details and catalog acquisition prices. Admin audit exports omit authentication collections.

## Cashier checkout and bill printing

Open **Cashier POS**, search for items or enter a barcode or exact SKU and press Enter. This adds one unit. F2 focuses search and F4 focuses payment. Change the quantity or select Retail or Wholesale per line. Each line uses the displayed catalog price for review and the server verifies it against the live price before posting. If quantities or prices change, review the cart again.

Choose Cash, Card, Bank Transfer or Other. Enter cash tendered or the exact non-cash payment. Optional customer details appear on the bill. **Complete sale & preview bill** posts the sale and opens the saved bill. The preview lets you select an 80 mm thermal layout or A4 invoice and use browser print or Save as PDF. For a physical roll printer, select the device's 80 mm paper setting. The browser print layout uses an 80 × 297 mm media size, which can paginate on long receipts. Device feeds and cutting depend on the printer. Reprint from **Sales History** using the original bill number.

Checkout commits the sale, payment, frozen sale lines, yard movements and audit event together. A duplicate request with the same operation key replays the existing record. An interrupted response retains the cart and operation key for retry. Product locks acquire in sorted order and stock updates check the balance revision and prior quantity. Stock assigned to another yard remains outside that transaction.

## Costs, corrections and reporting

A yard uses perpetual weighted-average inventory costing. Its average comes from integer-cent stock value divided by whole units. Each receipt adds its actual purchase value. A transfer carries a proportional share of the source stock value. Proportional cents round down with the remainder retained in the source until depletion. A sale freezes the unit average and the exact cents assigned to each line. Later purchases and product edits leave historical margin intact.

From **Sales History** in Local Admin, view the original sale and record a partial return or full void. The original yard and frozen prices determine the reversal. Only items confirmed sellable go back into available stock. The frozen cost of damaged returns is shown separately. A full void reverses the original sale month. Ordinary returns post on their correction date. An actual refund can accompany the correction or be recorded later, with its own date, amount, method and reference.

Reports use Asia/Colombo business dates, independent of rental months. Each yard's net sales minus net COGS determines its monthly profit. Maintenance equals 5% of positive monthly profit, rounded to the nearest cent. Losses remain visible. Multi-month and combined reports sum those yard-month allocations. Custom date ranges show estimates for partial months. Maintenance is an accounting allocation. Actual cash refunds and stock losses appear separately. Spare parts have their own financial domain.

## API

Paths below are relative to `/api/spare-parts`. Amounts in API input are LKR. Response fields ending in `Minor` are integer cents, except `unitCostMinor`, which can carry the fractional weighted-average basis. Writes to business records require a UUID v4 `Idempotency-Key`. Product and correction edits check record revisions.

| Scope | Endpoints |
| --- | --- |
| Yard authentication | POST `auth/login`, GET `auth/session`, POST `auth/setup`, POST `auth/logout` |
| Cashier inventory and dashboard | GET `yard/inventory`, `yard/products`, `yard/dashboard` |
| Cashier sales and bills | GET or POST `yard/sales`, GET `yard/sales/:id`, GET `yard/sales/:id/bill` |
| Cashier reports | GET `yard/reports`, `yard/profit` |
| Admin catalog | GET `admin/inventory` or `admin/products`, POST `admin/products`, PUT or DELETE `admin/products/:id` |
| Admin inventory accounting | POST `admin/stock-receipts`, `admin/stock-transfers`, `admin/stock-adjustments`. GET `admin/stock-movements` and `admin/reconciliation` |
| Admin sales and returns | GET `admin/sales`, `admin/sales/:id`, `admin/sales/:id/bill`. POST `admin/sales/:id/returns` and `admin/returns/:id/refunds` |
| Admin reports and account setup | GET `admin/reports`, `admin/maintenance`, `admin/yard-accounts`. POST `admin/yard-accounts/:yard/change-password` |

| Write | Request fields |
| --- | --- |
| Product create or edit | Catalog fields `sku`, `barcode`, `name`, `description`, `category`, `brand`, `model`, `compatibleModels`, `unit`, `supplier`, `supplierReference`, `notes`, `purchasePrice`, `retailPrice`, `wholesalePrice`, `reorderLevel`. Create accepts `opening` with the incoming allocation and receipt date. Edit requires `revision` and accepts `archived`. |
| Stock receipt | `productId`, `total`, optional `kosgama` and `avissawella`, `purchasePrice`, `date`, optional `supplier`, `reference` and `notes`. |
| Transfer or adjustment | Transfer uses `productId`, `source`, `destination`, `quantity`, `date`, `reason` and optional `reference`. Adjustment uses `productId`, `yard`, `delta`, `date`, `reason` and optional `reference`. Positive adjustments require `purchasePrice`. |
| Checkout | `items` with `productId`, `quantity`, `mode` and `expectedPrice`. Add `paymentMethod` and either `tendered` for cash or `paid` for another method. Optional `paymentReference`, `notes` and `customer` with `name`, `phone`, `company`. |
| Return or void | `revision`, `type` of `RETURN` or `VOID`, `date`, `reason`, and `lines` with `lineId`, `quantity`, and boolean `sellable`. An optional `refund` takes `amount`, `date`, `method`, and `reference`. A separately recorded refund takes the same fields plus the correction `revision`. |
| Yard credential administration | `currentPassword`, `revision`, boolean `enabled`, and the optional pair `newPassword` and `confirmPassword`. |

Sales support `start`, `end`, `page`, `search`, `status` and `paymentMethod`. Admin may select a yard. Reports support inclusive `start` and `end`. Credentials are excluded from all read APIs and audit records.

See [deployment and rollback](PRODUCTION_DEPLOYMENT_AND_ROLLBACK.md) for indexes and release order.

