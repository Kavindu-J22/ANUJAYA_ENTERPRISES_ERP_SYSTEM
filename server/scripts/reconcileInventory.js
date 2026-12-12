const mongoose = require('mongoose');
const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { connectDB } = require('../config/db');
const GlobalMachine = require('../models/GlobalMachine');
const GlobalSale = require('../models/GlobalSale');
const ChinaShipment = require('../models/ChinaShipment');
const LocalMachine = require('../models/LocalMachine');
const LocalCustomer = require('../models/LocalCustomer');
const LocalPayment = require('../models/LocalPayment');
const { allocations, resolveYardMachine } = require('../services/localInventory');

const units = value => Number.isSafeInteger(value) && value >= 0;
const sumBy = (map, key, value) => map.set(key, (map.get(key) || 0) + value);

function reconcile({ machines, sales, shipments, yard, customers, payments, snapshot }) {
  const verified = [];
  const suspected = [];
  const manualReview = [];
  const receipts = new Map();
  const confirmed = new Map();
  const cancelled = new Map();
  const identifiers = new Set(machines.map(machine => machine.id));
  const customerIds = new Set(customers.map(customer => customer.id));
  const collections = { globalMachines: machines, globalSales: sales, chinaShipments: shipments,
    localMachines: yard, localCustomers: customers, localPayments: payments };

  for (const [collection, records] of Object.entries(collections)) {
    const seen = new Set();
    for (const { id } of records) {
      if (!id || seen.has(id)) verified.push({ issue: 'missing-or-duplicate-id', collection, id });
      seen.add(id);
    }
  }

  const saleEvidence = new Map();
  const paymentReferences = new Map();
  for (const sale of sales) {
    if (sale.cancelled || (!sale.clientId && !sale.serialNumbers)) continue;
    const signature = JSON.stringify([sale.machineId, sale.date, sale.qty, sale.unitPrice, sale.clientId, sale.serialNumbers]);
    if (saleEvidence.has(signature)) suspected.push({ issue: 'possible-duplicate-sale', id: sale.id, otherId: saleEvidence.get(signature) });
    else saleEvidence.set(signature, sale.id);
  }
  for (const payment of payments) {
    if (!payment.refNo) continue;
    const reference = JSON.stringify([payment.customerId, payment.refNo]);
    if (paymentReferences.has(reference)) suspected.push({ issue: 'duplicate-payment-reference', id: payment.id, otherId: paymentReferences.get(reference) });
    else paymentReferences.set(reference, payment.id);
  }

  for (const sale of sales) {
    if (!identifiers.has(sale.machineId)) verified.push({ issue: 'orphan-sale', id: sale.id, machineId: sale.machineId });
    if (!units(sale.qty) || sale.qty === 0) verified.push({ issue: 'invalid-sale-quantity', id: sale.id });
    else sumBy(sale.cancelled ? cancelled : confirmed, sale.machineId, sale.qty);
  }
  for (const shipment of shipments) {
    const itemReceived = new Map();
    const itemIds = new Set();
    const receiptIds = new Set();
    for (const item of shipment.items || []) {
      if (!item.id || itemIds.has(item.id)) verified.push({ issue: 'duplicate-shipment-item', shipmentId: shipment.id, itemId: item.id });
      itemIds.add(item.id);
      if (!units(item.qtyOrdered) || !units(item.qtyReceived ?? 0) || !units(item.qtyShipped ?? 0) ||
          item.qtyReceived > item.qtyOrdered || item.qtyShipped > item.qtyOrdered) {
        verified.push({ issue: 'invalid-shipment-quantity', shipmentId: shipment.id, itemId: item.id });
      }
    }
    for (const receipt of shipment.goodsReceipts || []) {
      if (receiptIds.has(receipt.id)) verified.push({ issue: 'duplicate-receipt-id', shipmentId: shipment.id, id: receipt.id });
      receiptIds.add(receipt.id);
      if (receipt.intakeConfirmed !== true) continue;
      let total = 0;
      for (const line of receipt.itemsReceived || []) {
        const items = (shipment.items || []).filter(item => line.shipmentItemId
          ? item.id === line.shipmentItemId : item.sku === line.sku);
        if (items.length !== 1 || !units(line.qty) || !line.globalMachineId) {
          manualReview.push({ issue: 'unattributed-receipt-line', shipmentId: shipment.id, receiptId: receipt.id, sku: line.sku });
          continue;
        }
        total += line.qty;
        sumBy(receipts, line.globalMachineId, line.qty);
        sumBy(itemReceived, items[0].id, line.qty);
        if (!identifiers.has(line.globalMachineId)) verified.push({ issue: 'orphan-receipt', receiptId: receipt.id, machineId: line.globalMachineId });
      }
      if (total !== receipt.totalUnitsReceived) verified.push({ issue: 'receipt-total-mismatch', shipmentId: shipment.id, receiptId: receipt.id });
    }
    for (const item of shipment.items || []) {
      const documented = itemReceived.get(item.id) || 0;
      if ((item.qtyReceived ?? 0) !== documented) {
        suspected.push({ issue: 'receipt-history-difference', shipmentId: shipment.id, itemId: item.id,
          recorded: item.qtyReceived ?? 0, documented });
      }
      if (documented > item.qtyOrdered) verified.push({ issue: 'receipt-history-exceeds-order', shipmentId: shipment.id, itemId: item.id });
    }
  }

  for (const payment of payments) {
    if (!customerIds.has(payment.customerId)) verified.push({ issue: 'orphan-payment', id: payment.id, customerId: payment.customerId });
    if (!Number.isFinite(payment.amount) || payment.amount < 0) verified.push({ issue: 'invalid-payment-amount', id: payment.id });
  }

  const global = machines.map(machine => {
    const gross = machine.initialStock ?? machine.stock;
    const sold = confirmed.get(machine.id) || 0;
    const net = units(gross) ? gross - sold : null;
    if (net === null || net < 0) verified.push({ issue: 'invalid-or-oversold-global-stock', id: machine.id });
    const fallback = snapshot?.globalMachines?.find(item => item.id === machine.id);
    const fallbackGross = fallback?.initialStock ?? fallback?.stock ?? null;
    if (fallback && fallbackGross !== gross) suspected.push({ issue: 'snapshot-gross-difference', id: machine.id, gross, fallbackGross });
    return { id: machine.id, gross, sold, cancelled: cancelled.get(machine.id) || 0,
      documentedReceipts: receipts.get(machine.id) || 0, expectedAvailable: net, displayedAvailable: net === null ? null : Math.max(0, net) };
  });

  const { counts, serials } = allocations(customers, yard);
  const returns = new Map();
  for (const customer of customers) {
    for (const rental of customer.rentals || []) {
      const machine = resolveYardMachine(rental, yard);
      if (rental.status === 'Returned' && machine) sumBy(returns, machine.id, 1);
      if (rental.status === 'Active' && !machine && !rental.isPartnerMachine && rental.inventorySource !== 'EXTERNAL') {
        manualReview.push({ issue: 'unlinked-legacy-rental', customerId: customer.id, rentalId: rental.machineId });
      }
    }
  }
  for (const [, count] of serials) if (count > 1) suspected.push({ issue: 'duplicate-active-serial', count });
  const local = yard.map(machine => {
    const active = counts.get(machine.id) || 0;
    const net = units(machine.totalYardStock) ? machine.totalYardStock - active : null;
    if (net === null || net < 0) verified.push({ issue: 'invalid-or-overallocated-yard-stock', id: machine.id });
    return { id: machine.id, gross: machine.totalYardStock, active, returned: returns.get(machine.id) || 0,
      expectedAvailable: net, displayedAvailable: net === null ? null : Math.max(0, net) };
  });

  for (const [collection, records] of Object.entries(collections)) {
    const ids = new Set(records.map(record => record.id));
    for (const record of snapshot?.[collection] || []) {
      if (!ids.has(record.id)) suspected.push({ issue: 'snapshot-only-record', collection, id: record.id });
    }
  }
  return { global, local, verified, suspected, manualReview };
}

async function main() {
  const { values: args } = parseArgs({ options: { snapshot: { type: 'string' }, output: { type: 'string' } } });
  if (!await connectDB()) throw new Error('Configure a read-only MongoDB connection before reconciling.');
  try {
    const models = [GlobalMachine, GlobalSale, ChinaShipment, LocalMachine, LocalCustomer, LocalPayment];
    const [machines, sales, shipments, yard, customers, payments] = await Promise.all(models.map(model => model.find().lean()));
    const snapshot = args.snapshot ? JSON.parse(fs.readFileSync(args.snapshot, 'utf8')) : null;
    const result = reconcile({ machines, sales, shipments, yard, customers, payments, snapshot });
    const contents = JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2);
    if (args.output) fs.writeFileSync(args.output, contents, { flag: 'wx', mode: 0o600 });
    else console.log(contents);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error('Unable to complete the read-only reconciliation. Check database access and report paths.');
    process.exitCode = 1;
  });
}

module.exports = { reconcile };
