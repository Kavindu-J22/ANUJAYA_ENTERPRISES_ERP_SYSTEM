const { randomUUID } = require('node:crypto');
const { Product, Balance, Movement, InventoryEvent, YARDS } = require('../models/spareParts');
const { cleanFields, fail, numeric, runMutation, transaction } = require('./integrity');
const { cents, date, text } = require('./chinaTransactions');
const { yardId } = require('./sparePartAuth');

const MAX_MINOR = 1_000_000_000_000_000;
const qty = (value, field = 'Quantity', min = 0) => numeric(value, field, { min, integer: true });
const safeMoney = value => {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_MINOR) fail(400, 'Amount exceeds the supported monetary range.');
  return value;
};
const money = (value, field, min = 0) => safeMoney(cents(value, field, min));
const proportion = (value, count, total) => Number(BigInt(value) * BigInt(count) / BigInt(total));
const productFields = ['sku', 'barcode', 'name', 'description', 'category', 'brand', 'model', 'compatibleModels',
  'unit', 'supplier', 'supplierReference', 'notes', 'purchasePrice', 'retailPrice', 'wholesalePrice', 'reorderLevel'];
const receiptsFields = ['total', 'kosgama', 'avissawella', 'purchasePrice', 'date', 'supplier', 'reference', 'notes'];

function businessDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + '-' + values.month + '-' + values.day;
}

function allocations(input, min) {
  const total = qty(input.total, 'Incoming quantity', min);
  const kosgama = input.kosgama === undefined ? Math.ceil(total / 2) : qty(input.kosgama, 'Kosgama allocation');
  const avissawella = input.avissawella === undefined ? total - kosgama : qty(input.avissawella, 'Avissawella allocation');
  if (avissawella < 0 || kosgama + avissawella !== total) fail(400, 'The two allocations must add up to the incoming quantity.');
  return { total, allocations: { KOSGAMA: kosgama, AVISSAWELLA: avissawella } };
}

function productDetails(input) {
  const details = Object.fromEntries(productFields.slice(0, -4).map(key =>
    [key, text(input[key], key, ['sku', 'name', 'category'].includes(key))]));
  details.sku = details.sku.toUpperCase();
  if (details.sku.length > 80 || details.barcode.length > 80) fail(400, 'SKU and barcode must contain at most 80 characters.');
  return { ...details, unit: details.unit || 'Each',
    purchaseMinor: money(input.purchasePrice, 'Purchase price'),
    retailMinor: money(input.retailPrice, 'Retail price', 0.01),
    wholesaleMinor: money(input.wholesalePrice, 'Wholesale price', 0.01),
    reorderLevel: qty(input.reorderLevel ?? 0, 'Reorder level') };
}

async function lockProduct(id, session) {
  const product = await Product.findOneAndUpdate({ id }, { $inc: { stockRevision: 1 } },
    { session, returnDocument: 'after', timestamps: false }).lean();
  if (!product) fail(404, 'Spare part not found.');
  return product;
}

async function stock(productId, yard, session) {
  return Balance.findOne({ productId, yard }).session(session).lean();
}

async function move(before, delta, valueDelta, event, session) {
  const { productId, yard } = event;
  const previous = before?.quantity ?? 0;
  const quantity = previous + delta;
  const valueMinor = safeMoney((before?.valueMinor ?? 0) + valueDelta);
  if (!Number.isSafeInteger(quantity) || quantity < 0) fail(409, 'Insufficient stock or invalid resulting quantity.');
  if (valueMinor < 0 || (!quantity && valueMinor)) fail(409, 'The stock value requires reconciliation.');
  if (before) {
    const changed = await Balance.updateOne({ _id: before._id, revision: before.revision, quantity: previous },
      { $set: { quantity, valueMinor }, $inc: { revision: 1 } }, { session });
    if (!changed.matchedCount) fail(409, 'Stock changed. Refresh and try again.');
  } else {
    await Balance.create([{ productId, yard, quantity, valueMinor, revision: 0 }], { session });
  }
  await Movement.create([{ id: randomUUID(), ...event, before: previous, delta, after: quantity,
    unitCostMinor: valueDelta / delta, valueDeltaMinor: valueDelta, valueAfterMinor: valueMinor }], { session });
}

function mutation(scope, payload, context, Model, work) {
  return runMutation('spare:' + scope, payload, context, work, {
    requireKey: true, replay: (id, session) => Model.findOne({ id }).session(session || null).lean()
  });
}

async function receive(product, input, context, session, audit, min = 1) {
  const allocation = allocations(input, min);
  const receipt = {
    id: randomUUID(), productId: product.id, type: 'RECEIPT', ...allocation,
    purchaseMinor: money(input.purchasePrice, 'Actual purchase price'), date: date(input.date, 'Purchase date'),
    supplier: text(input.supplier, 'Supplier'), reference: text(input.reference, 'Document reference'),
    reason: text(input.notes, 'Notes'), actor: context.actor
  };
  receipt.valueMinor = safeMoney(receipt.purchaseMinor * receipt.total);
  for (const [yard, incoming] of Object.entries(receipt.allocations)) {
    if (!incoming) continue;
    await move(await stock(product.id, yard, session), incoming, receipt.purchaseMinor * incoming, {
      productId: product.id, yard, type: 'RECEIPT', transactionId: receipt.id, operationId: context.key,
      businessDate: receipt.date, actor: context.actor, reason: receipt.reason
    }, session);
  }
  await InventoryEvent.create([receipt], { session });
  await audit('spare.stock.receipt', receipt);
  return receipt;
}

function createProduct(body, context) {
  const input = cleanFields(body, [...productFields, 'opening']);
  const details = productDetails(input);
  const opening = input.opening ? cleanFields(input.opening, receiptsFields.filter(key => key !== 'purchasePrice')) : null;
  return mutation('product-create', input, context, Product, async (session, audit) => {
    const barcode = details.barcode;
    const values = { ...details, id: randomUUID(), archived: false, revision: 0 };
    if (!barcode) delete values.barcode;
    const [created] = await Product.create([values], { session });
    if (opening) await receive(values, { ...opening, purchasePrice: input.purchasePrice }, context, session, audit);
    await audit('spare.product.create', { id: values.id, sku: values.sku });
    return created.toObject();
  });
}

function changeProduct(id, body, context, archive = false) {
  const input = cleanFields(body, archive ? ['revision'] : [...productFields, 'revision', 'archived']);
  if ('archived' in input && typeof input.archived !== 'boolean') fail(400, 'Invalid product status.');
  return mutation('product-edit:' + id, { ...input, archive }, context, Product, async (session, audit) => {
    const previous = await lockProduct(id, session);
    if (input.revision !== previous.revision) fail(409, 'Product changed. Refresh before editing.');
    const values = archive ? { archived: true } : { ...productDetails(input), archived: input.archived ?? previous.archived };
    const unset = !archive && !values.barcode;
    if (unset) delete values.barcode;
    const updated = await Product.findOneAndUpdate({ id, revision: previous.revision }, {
      $set: values, ...(unset && { $unset: { barcode: 1 } }), $inc: { revision: 1 }
    }, { session, returnDocument: 'after' }).lean();
    await audit('spare.product.edit', { id, archived: updated.archived, revision: updated.revision });
    return updated;
  });
}

function writeStock(action, body, context) {
  const fields = {
    receipt: receiptsFields,
    transfer: ['source', 'destination', 'quantity', 'date', 'reference', 'reason'],
    adjustment: ['yard', 'delta', 'purchasePrice', 'date', 'reference', 'reason']
  }[action];
  const input = cleanFields(body, ['productId', ...fields]);
  const productId = text(input.productId, 'Product ID', true);
  return mutation(action, input, context, InventoryEvent, async (session, audit) => {
    const product = await lockProduct(productId, session);
    if (action === 'receipt') return receive(product, input, context, session, audit);
    const record = {
      id: randomUUID(), productId, type: action.toUpperCase(), date: date(input.date, 'Movement date'),
      reason: text(input.reason, 'Reason', true), reference: text(input.reference, 'Reference'), actor: context.actor
    };
    const event = { productId, type: record.type, transactionId: record.id, operationId: context.key,
      businessDate: record.date, reason: record.reason, actor: context.actor };
    if (action === 'transfer') {
      const source = yardId(input.source);
      const destination = yardId(input.destination);
      if (source === destination) fail(400, 'Choose two different yards.');
      const quantity = qty(input.quantity, 'Transfer quantity', 1);
      const from = await stock(productId, source, session);
      if (!from || from.quantity < quantity) fail(409, 'Source yard has insufficient stock.');
      const valueMinor = proportion(from.valueMinor, quantity, from.quantity);
      await move(from, -quantity, -valueMinor, { ...event, yard: source }, session);
      await move(await stock(productId, destination, session), quantity, valueMinor, { ...event, yard: destination }, session);
      Object.assign(record, { source, destination, quantity, valueMinor });
    } else {
      const yard = yardId(input.yard);
      const quantity = numeric(input.delta, 'Adjustment', { integer: true, min: -Number.MAX_SAFE_INTEGER });
      if (!quantity) fail(400, 'Adjustment quantity must be nonzero.');
      const before = await stock(productId, yard, session);
      if (quantity < 0 && (!before || -quantity > before.quantity)) fail(409, 'Yard has insufficient stock.');
      const valueMinor = quantity < 0 ? -proportion(before.valueMinor, -quantity, before.quantity) :
        safeMoney(money(input.purchasePrice, 'Verified unit cost') * quantity);
      await move(before, quantity, valueMinor, { ...event, yard }, session);
      Object.assign(record, { yard, quantity, valueMinor });
    }
    await InventoryEvent.create([record], { session });
    await audit('spare.stock.' + action, record);
    return record;
  });
}

async function inventory(yard) {
  return transaction(async session => {
    const balances = await Balance.find(yard ? { yard } : {}).session(session).lean();
    const productIds = new Set(balances.map(row => row.productId));
    const fields = 'id sku barcode name description category brand model compatibleModels unit retailMinor wholesaleMinor reorderLevel archived';
    const products = await Product.find(yard ? { id: { $in: [...productIds] } } : {})
      .select(yard ? fields : '').sort({ sku: 1 }).session(session).lean();
    const byProduct = new Map();
    for (const balance of balances) {
      if (!byProduct.has(balance.productId)) byProduct.set(balance.productId, {});
      byProduct.get(balance.productId)[balance.yard] = {
        quantity: balance.quantity, valueMinor: balance.valueMinor, revision: balance.revision
      };
    }
    return products.map(product => {
      const balances = byProduct.get(product.id) || {};
      if (yard) {
        const { quantity, valueMinor } = balances[yard];
        const belowCost = price => BigInt(price) * BigInt(quantity) < BigInt(valueMinor);
        return { ...product, quantity, belowCostRetail: belowCost(product.retailMinor), belowCostWholesale: belowCost(product.wholesaleMinor) };
      }
      return { ...product, balances, quantity: Object.values(balances).reduce((sum, row) => sum + row.quantity, 0) };
    });
  });
}

async function reconcile(session) {
  const balances = await Balance.find().session(session).lean();
  const movements = await Movement.aggregate([{ $group: {
    _id: { productId: '$productId', yard: '$yard' }, quantity: { $sum: '$delta' }, valueMinor: { $sum: '$valueDeltaMinor' }
  } }]).session(session);
  const actual = new Map(balances.map(row => [row.productId + ':' + row.yard, row]));
  const discrepancies = [];
  for (const row of movements) {
    const key = row._id.productId + ':' + row._id.yard;
    const balance = actual.get(key);
    if (!balance || row.quantity !== balance.quantity || row.valueMinor !== balance.valueMinor) {
      discrepancies.push({ ...row._id, expectedQuantity: row.quantity, expectedValueMinor: row.valueMinor,
        storedQuantity: balance?.quantity, storedValueMinor: balance?.valueMinor });
    }
    actual.delete(key);
  }
  for (const row of actual.values()) discrepancies.push({ productId: row.productId, yard: row.yard,
    expectedQuantity: 0, expectedValueMinor: 0, storedQuantity: row.quantity, storedValueMinor: row.valueMinor });
  return { checked: movements.length + actual.size, discrepancies };
}

module.exports = { businessDay, qty, money, safeMoney, proportion, lockProduct, stock, move, mutation,
  createProduct, changeProduct, writeStock, inventory, reconcile, YARDS };
