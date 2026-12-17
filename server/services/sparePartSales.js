const { randomUUID } = require('node:crypto');
const { Sale, Correction, Movement, YARDS } = require('../models/spareParts');
const store = require('../data/store');
const { cleanFields, fail, transaction } = require('./integrity');
const { text, date, range, search } = require('./chinaTransactions');
const { yardId } = require('./sparePartAuth');
const { businessDay, qty, money, safeMoney, proportion, lockProduct, stock, move, mutation } = require('./sparePartInventory');

const methods = ['Cash', 'Card', 'Bank Transfer', 'Other'];
const priceFields = { Retail: 'retailMinor', Wholesale: 'wholesaleMinor' };

function paymentMethod(value) {
  if (!methods.includes(value)) fail(400, 'Select a valid payment method.');
  return value;
}

function checkout(yard, body, context) {
  const input = cleanFields(body, ['items', 'paymentMethod', 'paid', 'tendered', 'paymentReference', 'customer', 'notes']);
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) fail(400, 'Add between 1 and 100 cart lines.');
  const items = input.items.map(raw => {
    const row = cleanFields(raw, ['productId', 'quantity', 'mode', 'expectedPrice']);
    if (!Object.hasOwn(priceFields, row.mode)) fail(400, 'Choose Retail or Wholesale.');
    return { productId: text(row.productId, 'Product ID', true), quantity: qty(row.quantity, 'Quantity', 1),
      mode: row.mode, expectedMinor: money(row.expectedPrice, 'Displayed price', 0.01) };
  });
  const customerInput = cleanFields(input.customer ?? {}, ['name', 'phone', 'company']);
  const customer = { name: text(customerInput.name, 'Customer name') || 'Walk-in Customer',
    phone: text(customerInput.phone, 'Phone'), company: text(customerInput.company, 'Company') };
  const method = paymentMethod(input.paymentMethod);
  return mutation('checkout:' + yard, input, context, Sale, async (session, audit) => {
    const grouped = new Map();
    for (const item of items) {
      if (!grouped.has(item.productId)) grouped.set(item.productId, []);
      grouped.get(item.productId).push(item);
    }
    const id = randomUUID();
    const day = businessDay();
    const billNo = (yard === 'KOSGAMA' ? 'KSG' : 'AVS') + '-POS-' + day.slice(0, 4) + '-' + id.toUpperCase();
    const lines = [];
    let quantity = 0;
    let revenueMinor = 0;
    let costMinor = 0;
    for (const productId of [...grouped.keys()].sort()) {
      const product = await lockProduct(productId, session);
      if (product.archived) fail(409, product.sku + ' is archived.');
      const balance = await stock(productId, yard, session);
      const cart = grouped.get(productId);
      const count = qty(cart.reduce((sum, row) => sum + row.quantity, 0), 'Cart quantity', 1);
      if (!balance || balance.quantity < count) fail(409, 'Insufficient stock for ' + product.sku + '. Review the cart.');
      let used = 0;
      let assigned = 0;
      for (const item of cart) {
        const unitPriceMinor = product[priceFields[item.mode]];
        if (item.expectedMinor !== unitPriceMinor) fail(409, 'The ' + item.mode.toLowerCase() + ' price of ' + product.sku + ' changed. Review the cart.');
        used += item.quantity;
        const nextCost = proportion(balance.valueMinor, used, balance.quantity);
        const cost = nextCost - assigned;
        assigned = nextCost;
        const revenue = safeMoney(unitPriceMinor * item.quantity);
        lines.push({ id: randomUUID(), productId, sku: product.sku, name: product.name, brand: product.brand, model: product.model,
          quantity: item.quantity, mode: item.mode, unitPriceMinor, unitCostMinor: balance.valueMinor / balance.quantity,
          revenueMinor: revenue, costMinor: cost, profitMinor: revenue - cost, returnedQuantity: 0 });
        revenueMinor = safeMoney(revenueMinor + revenue);
        costMinor = safeMoney(costMinor + cost);
      }
      quantity = qty(quantity + count);
      await move(balance, -count, -assigned, { productId, yard, type: 'SALE', transactionId: id,
        operationId: context.key, businessDate: day, actor: context.actor }, session);
    }
    const tenderedMinor = method === 'Cash' ? money(input.tendered, 'Cash tendered') : undefined;
    const paidMinor = method === 'Cash' ? revenueMinor : money(input.paid, 'Amount paid');
    if ((method === 'Cash' && tenderedMinor < revenueMinor) || paidMinor !== revenueMinor) {
      fail(400, 'Payment must cover the full bill total.');
    }
    const config = await store.getLocalConfig(session);
    const company = config.companyInfo || config.company || {};
    const issuer = { address: company.addressEn, phone: company.hotline, email: company.email, registration: company.regNo };
    const result = { id, billNo, yard, date: day, actor: context.actor, cashier: YARDS[yard] + ' cashier', issuer,
      status: 'COMPLETED', revision: 0, customer, lines, quantity, revenueMinor, costMinor, profitMinor: revenueMinor - costMinor,
      subtotalMinor: revenueMinor, paymentMethod: method, paymentStatus: 'PAID', paidMinor, tenderedMinor, changeMinor: tenderedMinor === undefined ? 0 : tenderedMinor - revenueMinor,
      paymentReference: text(input.paymentReference, 'Payment reference'), refundedMinor: 0, notes: text(input.notes, 'Notes') };
    const [sale] = await Sale.create([result], { session });
    await audit('spare.sale.checkout', { id, yard, billNo, quantity, revenueMinor, costMinor });
    return sale.toObject();
  });
}

function readRefund(input, limit, actor) {
  const row = cleanFields(input, ['amount', 'date', 'method', 'reference']);
  const amountMinor = money(row.amount, 'Refund amount', 0.01);
  if (amountMinor > limit) fail(409, 'Refund exceeds the unrefunded reversal.');
  return { id: randomUUID(), amountMinor, date: date(row.date, 'Refund date'), method: paymentMethod(row.method),
    reference: text(row.reference, 'Refund reference'), actor };
}

function correct(id, body, context) {
  const input = cleanFields(body, ['revision', 'type', 'lines', 'date', 'reason', 'refund']);
  if (!['VOID', 'RETURN'].includes(input.type)) fail(400, 'Select a correction type.');
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 100) fail(400, 'Select the corrected items.');
  return mutation('correction:' + id, input, context, Correction, async (session, audit) => {
    const sale = await Sale.findOne({ id }).session(session).lean();
    if (!sale) fail(404, 'Sale not found.');
    if (input.revision !== sale.revision || ['VOID', 'RETURNED'].includes(sale.status)) fail(409, 'Sale changed or was already reversed.');
    const fullVoid = input.type === 'VOID';
    if (fullVoid && sale.status !== 'COMPLETED') fail(409, 'Use a return for any remaining items.');
    const correctionDate = date(input.date, 'Correction date');
    if (correctionDate < sale.date || correctionDate > businessDay()) fail(400, 'Correction date must be between the sale date and today.');
    const reason = text(input.reason, 'Reason', true);
    const record = { id: randomUUID(), saleId: id, yard: sale.yard, type: input.type, date: correctionDate,
      postingDate: fullVoid ? sale.date : correctionDate, reason, actor: context.actor, revision: 0,
      lines: [], quantity: 0, revenueMinor: 0, costMinor: 0, lossMinor: 0 };
    const byId = new Map(sale.lines.map(line => [line.id, line]));
    const seen = new Set();
    const restores = new Map();
    for (const raw of input.lines) {
      const item = cleanFields(raw, ['lineId', 'quantity', 'sellable']);
      const line = byId.get(item.lineId);
      const quantity = qty(item.quantity, 'Returned quantity', 1);
      if (!line || seen.has(item.lineId) || typeof item.sellable !== 'boolean') fail(400, 'Select each sale line once and confirm its condition.');
      if (quantity + line.returnedQuantity > line.quantity) fail(409, 'Quantity exceeds the unreturned units for ' + line.sku + '.');
      seen.add(item.lineId);
      const returned = line.returnedQuantity + quantity;
      const costMinor = proportion(line.costMinor, returned, line.quantity) -
        proportion(line.costMinor, line.returnedQuantity, line.quantity);
      const revenueMinor = quantity * line.unitPriceMinor;
      record.lines.push({ lineId: item.lineId, productId: line.productId, quantity, sellable: item.sellable, revenueMinor, costMinor });
      record.quantity += quantity;
      record.revenueMinor += revenueMinor;
      record.costMinor += costMinor;
      line.returnedQuantity = returned;
      if (item.sellable) {
        const restore = restores.get(line.productId) || { quantity: 0, value: 0 };
        restore.quantity += quantity;
        restore.value += costMinor;
        restores.set(line.productId, restore);
      } else {
        record.lossMinor += costMinor;
      }
    }
    const isFull = sale.lines.every(line => line.returnedQuantity === line.quantity);
    if (fullVoid && !isFull) fail(400, 'A void must reverse every item on the bill.');
    const refund = input.refund ? readRefund(input.refund, record.revenueMinor, context.actor) : null;
    if (refund && (refund.date < correctionDate || refund.date > businessDay())) fail(400, 'Refund date must be between correction date and today.');
    record.refunds = refund ? [refund] : [];
    record.refundedMinor = refund?.amountMinor ?? 0;
    for (const productId of [...restores.keys()].sort()) {
      await lockProduct(productId, session);
      const { quantity, value } = restores.get(productId);
      await move(await stock(productId, sale.yard, session), quantity, value, { productId, yard: sale.yard, type: input.type,
        transactionId: record.id, operationId: context.key, businessDate: correctionDate, reason, actor: context.actor }, session);
    }
    await Sale.updateOne({ _id: sale._id, revision: sale.revision }, { $set: { lines: sale.lines,
      status: fullVoid ? 'VOID' : isFull ? 'RETURNED' : 'PARTIAL_RETURN' },
      $inc: { revision: 1, refundedMinor: record.refundedMinor } }, { session });
    const [created] = await Correction.create([record], { session });
    await audit('spare.sale.' + input.type.toLowerCase(), { id, correctionId: record.id, yard: sale.yard,
      quantity: record.quantity, revenueMinor: record.revenueMinor, restocked: [...restores.keys()], refundedMinor: record.refundedMinor });
    return created.toObject();
  });
}

function refundCorrection(id, body, context) {
  const input = cleanFields(body, ['amount', 'date', 'method', 'reference', 'revision']);
  return mutation('refund:' + id, input, context, Correction, async (session, audit) => {
    const record = await Correction.findOne({ id }).session(session).lean();
    if (!record) fail(404, 'Credit correction not found.');
    if (record.revision !== input.revision) fail(409, 'Credit correction changed. Refresh and retry.');
    const { revision, ...payment } = input;
    const refund = readRefund(payment, record.revenueMinor - record.refundedMinor, context.actor);
    if (refund.date < record.date || refund.date > businessDay()) fail(400, 'Refund date must be between correction date and today.');
    const updated = await Correction.findOneAndUpdate({ id, revision }, { $push: { refunds: refund },
      $inc: { revision: 1, refundedMinor: refund.amountMinor } }, { session, returnDocument: 'after' }).lean();
    await Sale.updateOne({ id: record.saleId }, { $inc: { revision: 1, refundedMinor: refund.amountMinor } }, { session });
    await audit('spare.sale.refund', { id: record.saleId, correctionId: id, yard: record.yard, refundId: refund.id, amountMinor: refund.amountMinor });
    return updated;
  });
}

async function sales(query, authorizedYard) {
  const filter = {};
  const yard = authorizedYard || (query.yard ? yardId(query.yard) : null);
  if (yard) filter.yard = yard;
  range(query, 'date', filter);
  for (const field of ['status', 'paymentMethod']) {
    if (query[field]) filter[field] = text(query[field], field);
  }
  search(query, ['billNo', 'customer.name', 'customer.company', 'customer.phone'], filter);
  const page = qty(query.page ?? 0, 'Page');
  if (page > 100000) fail(400, 'Page exceeds the supported range.');
  return transaction(async session => {
    const rows = await Sale.find(filter).sort({ createdAt: -1, id: 1 }).skip(page * 50).limit(50).session(session).lean();
    const [summary] = await Sale.aggregate([{ $match: filter }, { $group: {
      _id: null, total: { $sum: 1 }, originalMinor: { $sum: '$revenueMinor' }, refundedMinor: { $sum: '$refundedMinor' }
    } }]).session(session);
    return { rows, total: summary?.total ?? 0, originalMinor: summary?.originalMinor ?? 0, refundedMinor: summary?.refundedMinor ?? 0, page };
  });
}

async function saleDetails(id, yard, session = null) {
  const sale = await Sale.findOne({ id, ...(yard && { yard }) }).session(session).lean();
  if (!sale) fail(404, 'Sale not found.');
  return sale;
}

function bill(sale) {
  const { id, billNo, yard, date, createdAt, cashier, customer, issuer, quantity, revenueMinor, paymentMethod,
    paymentReference, paidMinor, tenderedMinor, changeMinor, refundedMinor, status, lines } = sale;
  return { id, billNo, yard, date, createdAt, cashier, customer, issuer, quantity, revenueMinor, paymentMethod,
    paymentReference, paidMinor, tenderedMinor, changeMinor, refundedMinor, status,
    lines: lines.map(({ sku, name, quantity, unitPriceMinor, revenueMinor, returnedQuantity }) =>
      ({ sku, name, quantity, unitPriceMinor, revenueMinor, returnedQuantity })) };
}

function empty() {
  return { sales: 0, units: 0, revenueMinor: 0, costMinor: 0, profitMinor: 0, maintenanceMinor: 0,
    finalMinor: 0, reversalMinor: 0, refundMinor: 0, damagedMinor: 0, adjustmentLossMinor: 0,
    retailMinor: 0, wholesaleMinor: 0, payments: Object.fromEntries(methods.map(method => [method, 0])) };
}

function addTotals(target, source) {
  for (const key of Object.keys(target)) {
    if (key === 'payments') for (const method of methods) target.payments[method] += source.payments[method];
    else target[key] = safeMoney(target[key] + source[key]);
  }
}

function monthEnd(month) {
  const cursor = new Date(month + '-01T00:00:00Z');
  cursor.setUTCMonth(cursor.getUTCMonth() + 1, 0);
  return cursor.toISOString().slice(0, 10);
}

async function reportData(query, yard, session) {
  const filter = yard ? { yard } : {};
  const period = range(query, 'date', {});
  const inside = day => (!period.start || day >= period.start) && (!period.end || day <= period.end);
  const saleRows = await Sale.find(filter).session(session).lean();
  const corrections = await Correction.find(filter).session(session).lean();
  const adjustments = await Movement.find({ ...filter, type: 'ADJUSTMENT', delta: { $lt: 0 } }).session(session).lean();
  const byId = new Map(saleRows.map(sale => [sale.id, sale]));
  const months = new Set([businessDay().slice(0, 7)]);
  const groups = new Map();
  const rowFor = (yard, day) => {
    const month = day.slice(0, 7);
    months.add(month);
    if (!inside(day)) return null;
    const key = yard + ':' + month;
    if (!groups.has(key)) groups.set(key, { yard, month, ...empty() });
    return groups.get(key);
  };
  for (const sale of saleRows) {
    const row = rowFor(sale.yard, sale.date);
    if (!row) continue;
    row.sales += sale.status === 'VOID' ? 0 : 1;
    row.units += sale.quantity;
    row.revenueMinor += sale.revenueMinor;
    row.costMinor += sale.costMinor;
    row.payments[sale.paymentMethod] += sale.revenueMinor;
    for (const item of sale.lines) row[item.mode === 'Retail' ? 'retailMinor' : 'wholesaleMinor'] += item.revenueMinor;
  }
  for (const correction of corrections) {
    const row = rowFor(correction.yard, correction.postingDate);
    const sale = byId.get(correction.saleId);
    if (row && sale) {
      row.units -= correction.quantity;
      row.revenueMinor -= correction.revenueMinor;
      row.costMinor -= correction.costMinor;
      row.reversalMinor += correction.revenueMinor;
      row.damagedMinor += correction.lossMinor;
      row.payments[sale.paymentMethod] -= correction.revenueMinor;
      const lines = new Map(sale.lines.map(line => [line.id, line]));
      for (const item of correction.lines) row[lines.get(item.lineId).mode === 'Retail' ? 'retailMinor' : 'wholesaleMinor'] -= item.revenueMinor;
    }
    for (const refund of correction.refunds) {
      const row = rowFor(correction.yard, refund.date);
      if (row) row.refundMinor += refund.amountMinor;
    }
  }
  for (const movement of adjustments) {
    const row = rowFor(movement.yard, movement.businessDate);
    if (row) row.adjustmentLossMinor -= movement.valueDeltaMinor;
  }
  const yards = Object.fromEntries((yard ? [yard] : Object.keys(YARDS)).map(id => [id, empty()]));
  const combined = empty();
  const monthly = [...groups.values()].sort((a, b) => b.month.localeCompare(a.month) || a.yard.localeCompare(b.yard));
  for (const row of monthly) {
    row.profitMinor = safeMoney(row.revenueMinor - row.costMinor);
    row.maintenanceMinor = row.profitMinor > 0 ? Math.floor((row.profitMinor + 10) / 20) : 0;
    row.finalMinor = row.profitMinor - row.maintenanceMinor;
    row.partial = (period.start && period.start > row.month + '-01') || (period.end && period.end < monthEnd(row.month)) || false;
    const { yard, month, partial, ...totals } = row;
    addTotals(yards[yard], totals);
  }
  for (const totals of Object.values(yards)) addTotals(combined, totals);
  return { period, months: [...months].sort().reverse(), monthly, yards, combined };
}

function report(query, yard) {
  return transaction(session => reportData(query, yard, session));
}

module.exports = { checkout, correct, refundCorrection, sales, saleDetails, bill, report, reportData };
