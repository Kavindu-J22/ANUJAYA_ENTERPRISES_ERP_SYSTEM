# Inventory accounting rules

| Field or record | Meaning |
| --- | --- |
| Shipment item `qtyOrdered` | Units on the purchase order. Sales, rentals, payments and receiving leave it unchanged. |
| Shipment item `qtyShipped` | Units documented as shipped. Receipt processing leaves it unchanged. |
| Shipment item `qtyReceived` | Physical units accepted against the item. A receipt posts its delta to the same verified Global SKU and records the item ID, quantity and actor. |
| Global Machine `initialStock` | Gross units recorded in the Global pool. This includes posted receipts and authorized adjustments. Historical `stock` is used when `initialStock` is absent. |
| Global availability | Gross units minus confirmed, non-cancelled sale units by SKU. The UI displays zero when a historical record is oversold. Reconciliation reports the signed difference. |
| Local Machine `totalYardStock` | Gross yard units. Zero is a valid quantity. |
| Local yard availability | Gross yard units minus linked active rentals, including rentals of archived customers. Each active rental row represents one physical machine. |
| Returned rental | The same rental row marked returned. Reverting it to active requires available inventory and a free serial number. |
| External or partner rental | A customer rental outside the company yard inventory. |
| Authorization and audit | Stock movement events link to an authenticated role identity, operation, affected records and quantity changes. The instance uses shared Admin and Partner accounts. |

A Global pool of 46 units with a sale of three units has 43 available. Editing that sale to five reduces availability to 41. Cancelling it restores 46 and reinstating it returns availability to 41. The gross stock, ordered quantity and received quantity remain 46 throughout those sale changes.

Verify the warehouse SKU and prior stock evidence before receiving historical imports or ambiguous catalog mappings. An administrator can verify an unreceived item from the Stock Intake tab. Prior receipt lines that conflict with the recorded quantity require reconciliation.

Goods receipt changes the historical intake and Global gross balance in one commit. A receipt of 10 against 46 ordered leaves 36 open. A replay with the same idempotency key leaves both balances unchanged. Shipments can retain their logistics status during partial intake. The per-item statuses and quantities show physical progress.

The catalog SKU determines Global sale and receipt identity. Local rental IDs identify rental records. `yardMachineId` identifies the inventory item. Legacy rentals link through an unambiguous exact code or exact normalized model when suitable. Review ambiguous or unlinked records before a correction. Global and Local balances operate independently. The machinery data model has no dedicated transfer, reservation or write-off ledger.

Spare parts use a separate product-and-yard movement ledger. Opening and subsequent receipts add stock. Sales reduce only the selling yard. Transfers carry source cost, and verified sellable returns restore the original yard. See [Spare parts and POS](SPARE_PARTS_SYSTEM.md) for cost basis and reconciliation.
