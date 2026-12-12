const { randomUUID } = require('node:crypto');
const ChinaShipment = require('../models/ChinaShipment');
const GlobalMachine = require('../models/GlobalMachine');
const { fail, numeric, cleanFields, runMutation } = require('./integrity');
const { grossStock } = require('./globalInventory');
const { calculateShipmentFinancialSummary } = require('./chinaImportService');

function withSummary(shipment) {
  return shipment ? { ...shipment, financialSummary: calculateShipmentFinancialSummary(shipment) } : null;
}

function receiptLines(items) {
  if (!Array.isArray(items) || items.length === 0) fail(400, 'Select at least one shipment item.');
  const seen = new Set();
  return items.map(item => {
    const { id, qtyReceived } = cleanFields(item, ['id', 'qtyReceived']);
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) fail(400, 'Shipment item IDs must be unique and non-empty.');
    seen.add(id);
    return { id, qty: numeric(qtyReceived, 'Receipt quantity', { min: 1, integer: true }) };
  });
}

const normalize = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function verifyReceiptMapping(shipment, item, machine) {
  if (item.mappingStatus === 'verified') return;
  const model = normalize(item.model);
  const brand = normalize(item.brand);
  const exact = model && [machine.model, machine.name].some(name => normalize(name) === model) &&
    (!brand || normalize(machine.brand) === brand);
  if (shipment.isHistorical || !exact || item.mappingStatus?.startsWith('conflict')) {
    fail(409, `Verify the Global SKU and prior warehouse intake for shipment item ${item.id}.`);
  }
}

function checkReceiptHistory(shipment, item, beforeReceived) {
  let documented = 0;
  let matched = false;
  for (const receipt of shipment.goodsReceipts || []) {
    if (receipt.intakeConfirmed !== true) continue;
    if (!receipt.itemsReceived?.length) fail(409, 'A prior receipt is missing item evidence. Reconcile the shipment before receiving more stock.');
    for (const line of receipt.itemsReceived) {
      if (line.shipmentItemId ? line.shipmentItemId !== item.id : line.sku !== item.sku) continue;
      matched = true;
      if (!Number.isSafeInteger(line.qty) || line.qty < 1) {
        fail(409, `Prior intake for ${item.sku} needs reconciliation before another receipt can be posted.`);
      }
      documented += line.qty;
    }
  }
  if (matched && documented !== beforeReceived) {
    fail(409, `Recorded intake for ${item.sku} conflicts with its receipt history.`);
  }
}

async function verifyChinaItemSku(shipmentId, itemId, payload, context) {
  const { globalMachineId, reason } = cleanFields(payload, ['globalMachineId', 'reason']);
  if (typeof globalMachineId !== 'string' || !globalMachineId.trim() ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
    fail(400, 'Enter the confirmed warehouse SKU and the verification reason.');
  }
  const shipment = await runMutation(`china-sku:${shipmentId}:${itemId}`, payload, context, async (session, audit) => {
    const current = await ChinaShipment.findOne({ id: shipmentId }).session(session);
    if (!current) fail(404, 'Shipment not found.');
    const matches = current.items.filter(item => item.id === itemId);
    if (matches.length !== 1) fail(400, 'Unknown or ambiguous shipment item.');
    const [item] = matches;
    if (current.status === 'closed' || (item.qtyReceived ?? 0) !== 0) {
      fail(409, 'This item already has physical intake or belongs to a closed shipment.');
    }
    checkReceiptHistory(current, item, 0);
    if (!await GlobalMachine.exists({ id: globalMachineId }).session(session)) fail(404, 'Warehouse SKU not found.');
    const previousSku = item.globalMachineId || item.sku;
    item.globalMachineId = globalMachineId;
    item.mappingStatus = 'verified';
    await current.save({ session });
    await audit('china.sku-verified', { shipmentId, shipmentItemId: itemId, machineId: globalMachineId, previousSku, reason });
    return current.toObject();
  }, { replay: (id, session) => ChinaShipment.findOne({ id }).session(session || null).lean() });
  return withSummary(shipment);
}

async function receiveChinaShipmentStock(id, payload, context) {
  const data = cleanFields(payload, ['items', 'receiptDate', 'warehouseLocation', 'notes']);
  const lines = receiptLines(data.items);
  if (data.receiptDate !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(data.receiptDate) ||
      !Number.isFinite(Date.parse(data.receiptDate)) ||
      new Date(data.receiptDate).toISOString().slice(0, 10) !== data.receiptDate)) {
    fail(400, 'Enter a valid receipt date.');
  }

  const shipment = await runMutation(`receipt:${id}`, data, context, async (session, audit) => {
    const current = await ChinaShipment.findOne({ id }).session(session);
    if (!current) fail(404, 'Shipment not found.');
    if (current.status === 'closed') fail(409, 'The shipment is closed.');
    const received = [];
    const movements = [];
    for (const line of lines) {
      const matches = current.items.filter(item => item.id === line.id);
      if (matches.length !== 1) fail(400, `Unknown or ambiguous shipment item ${line.id}.`);
      const [item] = matches;
      const ordered = numeric(item.qtyOrdered, 'Ordered quantity', { integer: true });
      const beforeReceived = numeric(item.qtyReceived ?? 0, 'Recorded received quantity', { integer: true });
      if (line.qty > ordered - beforeReceived) fail(409, `Receipt exceeds the remaining quantity for ${item.sku}.`);
      checkReceiptHistory(current, item, beforeReceived);
      const sku = item.globalMachineId || item.sku;
      const machine = await GlobalMachine.findOne({ id: sku }).session(session).lean();
      if (!machine) fail(409, `Register and verify Global SKU ${sku} before receiving stock.`);
      verifyReceiptMapping(current, item, machine);

      const before = grossStock(machine);
      const after = numeric(before + line.qty, 'Gross stock', { integer: true });
      await GlobalMachine.updateOne({ _id: machine._id }, { $set: { initialStock: after } }, { session, runValidators: true });
      item.qtyReceived = beforeReceived + line.qty;
      item.stockIntakeStatus = item.qtyReceived === ordered ? 'received' : 'partially_received';
      received.push({ shipmentItemId: item.id, sku: item.sku, model: item.model, qty: line.qty, globalMachineId: sku });
      movements.push({ shipmentId: current.id, shipmentItemId: item.id, machineId: sku, before, delta: line.qty, after });
    }

    const receiptId = `GR-${randomUUID()}`;
    const total = received.reduce((sum, line) => sum + line.qty, 0);
    current.goodsReceipts.push({
      id: receiptId,
      receiptDate: data.receiptDate || new Date().toISOString().slice(0, 10),
      receivedBy: context.actor,
      warehouseLocation: data.warehouseLocation,
      totalUnitsReceived: total,
      itemsReceived: received,
      notes: data.notes
    });
    current.auditLogs.push({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      action: 'Goods Receipt & Stock Intake',
      user: context.actor,
      details: `Received ${total} units into Global Warehouse (${receiptId})`
    });
    if (current.items.every(item => item.qtyReceived === item.qtyOrdered)) current.status = 'received';
    await current.save({ session });
    for (const changes of movements) await audit('china.goods-receipt', { ...changes, receiptId });
    return current.toObject();
  }, {
    requireKey: true,
    replay: async (savedId, session) => ChinaShipment.findOne({ id: savedId }).session(session || null).lean()
  });
  return withSummary(shipment);
}

module.exports = { withSummary, receiveChinaShipmentStock, verifyChinaItemSku };
