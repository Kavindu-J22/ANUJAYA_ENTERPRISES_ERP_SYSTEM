const GlobalMachine = require('../models/GlobalMachine');
const GlobalSale = require('../models/GlobalSale');
const { fail, numeric, modelFields } = require('./integrity');

function idQuery(id) {
  return typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)
    ? { $or: [{ id }, { _id: id }] }
    : { id };
}

function grossStock(machine) {
  return numeric(machine.initialStock ?? machine.stock ?? 0, 'Recorded gross stock', { integer: true });
}

async function activeSold(machineId, session) {
  const sales = await GlobalSale.find({ machineId, cancelled: { $ne: true } }).select('qty').session(session).lean();
  return sales.reduce((sum, sale) => sum + numeric(sale.qty ?? 1, 'Recorded sale quantity', { min: 1, integer: true }), 0);
}

async function lockMachine(id, session) {
  const machine = await GlobalMachine.findOneAndUpdate(
    { id }, { $inc: { inventoryRevision: 1 } },
    { returnDocument: 'after', session, timestamps: false }
  ).lean();
  if (!machine) fail(404, `Unknown Global SKU ${id}.`);
  return machine;
}

function saleFields(data, isCreate) {
  const orderFields = ['sourceOrderId', 'sourceOrderLineId', 'sourceOrderNo', 'orderInvoiceNo', 'sourceType'];
  const clean = modelFields(GlobalSale, data, isCreate ? orderFields : ['id', ...orderFields]);
  if (isCreate || 'qty' in clean) clean.qty = numeric(clean.qty, 'Sale quantity', { min: 1, integer: true });
  if ('cancelled' in clean && typeof clean.cancelled !== 'boolean') fail(400, 'Cancellation must be a boolean.');
  return clean;
}

function globalMachineFields(data, isCreate) {
  const clean = modelFields(GlobalMachine, data, isCreate ? ['inventoryRevision'] : ['id', 'inventoryRevision']);
  if (isCreate || 'initialStock' in clean) {
    clean.initialStock = numeric(clean.initialStock ?? 0, 'Gross stock', { integer: true });
  }
  return clean;
}

async function checkSaleMovement(previous, next, session) {
  const verify = previous?.machineId === next?.machineId ? [] :
    [previous?.machineId, next?.machineId].filter(Boolean);
  return (await checkSaleMovements([previous], [next], session, verify)).changes;
}

async function checkSaleMovements(previous, next, session, verify = []) {
  const quantities = new Map(verify.map(id => [id, 0]));
  const required = new Set(verify);
  for (const [sales, direction] of [[previous, 1], [next, -1]]) {
    for (const sale of sales) {
      if (!sale?.machineId || sale.cancelled) continue;
      const qty = numeric(sale.qty ?? 1, 'Sale quantity', { min: 1, integer: true });
      quantities.set(sale.machineId, (quantities.get(sale.machineId) || 0) + direction * qty);
    }
  }
  const changes = [];
  const machines = new Map();
  for (const id of [...quantities.keys()].sort()) {
    const delta = quantities.get(id);
    if (!delta && !required.has(id)) continue;
    const machine = await lockMachine(id, session);
    machines.set(id, machine);
    if (!delta) continue;
    const available = grossStock(machine) - await activeSold(id, session);
    if (delta < 0 && available + delta < 0) fail(409, `Insufficient stock for ${id}.`);
    changes.push({ machineId: id, before: available, delta, after: available + delta });
  }
  return { changes, machines };
}

module.exports = { idQuery, grossStock, activeSold, lockMachine, saleFields, globalMachineFields, checkSaleMovement, checkSaleMovements };

