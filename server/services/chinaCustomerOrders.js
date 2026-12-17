const { randomUUID } = require('node:crypto');
const Order = require('../models/ChinaCustomerOrder');
const InvoiceRevision = require('../models/ChinaInvoiceRevision');
const Sale = require('../models/GlobalSale');
const Machine = require('../models/GlobalMachine');
const Client = require('../models/GlobalClient');
const store = require('../data/store');
const { checkSaleMovements } = require('./globalInventory');
const { cleanFields, fail, numeric } = require('./integrity');
const { text, date, cents, paymentStatus, paymentFields, payment, initialPaymentFields,
  initialPayments, settlement, mutate, range, search } = require('./chinaTransactions');

const customerFields = ['name', 'businessName', 'contactPerson', 'phone', 'email', 'billingAddress',
  'deliveryAddress', 'region', 'customerReference'];
const orderFields = ['orderDate', 'customerId', 'customerSnapshot', 'items', 'expectedDeliveryDate', 'deliveryInstructions', 'notes'];
const approvalFields = ['approvalDate', 'saleDate', 'dispatchDate', 'creditDueDate', 'paymentTerms', 'approvalNotes', 'warranties'];
const itemFields = ['id', 'machineId', 'qty', 'unitPrice', 'serialNumbers', 'warranty'];

async function orderDetails(input, previous, session) {
  const customerId = text(input.customerId, 'Customer ID');
  if (customerId && customerId !== previous?.customerId && !await Client.exists({ id: customerId }).session(session)) {
    fail(400, 'The selected customer no longer exists.');
  }
  const customer = cleanFields(input.customerSnapshot, customerFields);
  const customerSnapshot = Object.fromEntries(customerFields.map(key => [key, text(customer[key], key, key === 'name')]));
  if (customerSnapshot.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerSnapshot.email)) {
    fail(400, 'Enter a valid customer email.');
  }
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 200) {
    fail(400, 'An order must contain between 1 and 200 machine lines.');
  }
  const orderDate = date(input.orderDate, 'Order date');
  const expectedDeliveryDate = date(input.expectedDeliveryDate, 'Expected delivery date', false);
  if (expectedDeliveryDate && expectedDeliveryDate < orderDate) fail(400, 'Delivery date cannot precede the order date.');
  const known = new Map((previous?.items || []).map(line => [line.id, line]));
  const seen = new Set();
  const machines = new Map();
  const items = [];
  let total = 0;
  let totalQuantity = 0;
  for (const raw of input.items) {
    const body = cleanFields(raw, itemFields);
    const before = body.id ? known.get(body.id) : undefined;
    if (body.id && (!before || seen.has(body.id))) fail(400, 'Invalid or repeated order line ID.');
    if (body.id) seen.add(body.id);
    const machineId = text(body.machineId, 'Machine SKU', true);
    const preserved = before?.machineId === machineId;
    if (!preserved && !machines.has(machineId)) {
      const machine = await Machine.findOne({ id: machineId }).session(session).lean();
      if (!machine) fail(400, `Unknown Global SKU ${machineId}.`);
      machines.set(machineId, machine);
    }
    const machine = preserved ? before : machines.get(machineId);
    const qty = numeric(body.qty, 'Quantity', { min: 1, integer: true });
    const unitPrice = cents(body.unitPrice, 'Unit selling price', 0.01);
    total += qty * unitPrice;
    totalQuantity += qty;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(totalQuantity)) fail(400, 'Order total exceeds the supported range.');
    items.push({
      ...(preserved && previous.orderStatus === 'APPROVED' ? before : {}),
      id: before?.id || randomUUID(), machineId, brand: machine.brand, model: machine.model,
      description: preserved ? machine.description : machine.name,
      qty, unitPrice: unitPrice / 100, lineTotalLkr: qty * unitPrice / 100,
      serialNumbers: text(body.serialNumbers, 'Serial numbers'), warranty: text(body.warranty, 'Warranty')
    });
  }
  return { customerId, customerSnapshot, items, totalQuantity, totalAmountLkr: total / 100,
    orderDate, expectedDeliveryDate, deliveryInstructions: text(input.deliveryInstructions, 'Delivery instructions'),
    notes: text(input.notes, 'Order notes') };
}

// Cumulative proportional rounding accounts for every cent and caps each line at its revenue.
function allocatePayments(items, total, paid) {
  let revenue = 0n;
  let allocated = 0n;
  return items.map(item => {
    revenue += BigInt(cents(item.lineTotalLkr, 'Line total'));
    const cumulative = revenue * BigInt(paid) / BigInt(total);
    const share = Number(cumulative - allocated);
    allocated = cumulative;
    return share;
  });
}

function paidSales(order) {
  const amounts = allocatePayments(order.items, cents(order.totalAmountLkr, 'Order total'), cents(order.paidAmountLkr, 'Paid amount'));
  return order.items.map((item, index) => ({
    id: item.saleId, date: order.saleDate, machineId: item.machineId, qty: item.qty, unitPrice: item.unitPrice,
    frozenUnitCost: item.frozenUnitCost, frozenExchangeRate: item.frozenExchangeRate,
    customer: order.customerSnapshot.name, phone: order.customerSnapshot.phone, region: order.customerSnapshot.region,
    clientId: order.customerId, serialNumbers: item.serialNumbers, warranty: item.warranty,
    ownershipCategory: item.ownershipCategory, profitAllocation: item.profitAllocation,
    anujayaProfitShare: item.anujayaProfitShare, globalProfitShare: item.globalProfitShare,
    sourceShipmentId: item.sourceShipmentId, sourceShipmentItemId: item.sourceShipmentItemId, sourceSku: item.sourceSku,
    payment: order.paymentMethod, paymentStatus: paymentStatus(cents(item.lineTotalLkr, 'Line total'), amounts[index], 'CREDIT'),
    paidAmount: amounts[index] / 100, cancelled: false,
    sourceOrderId: order.id, sourceOrderLineId: item.id, sourceOrderNo: order.orderNo, orderInvoiceNo: order.invoiceNo,
    sourceType: 'CHINA_CUSTOMER_ORDER'
  }));
}

function invoice(order) {
  const { id, invoiceNo, invoiceRevision, orderNo, orderDate, customerSnapshot, saleDate, approvalDate,
    expectedDeliveryDate, dispatchDate, paymentTerms, creditDueDate, deliveryInstructions, notes,
    totalQuantity, totalAmountLkr, paidAmountLkr, outstandingAmountLkr, paymentStatus,
    paymentMethod, paymentDate, paymentReference, orderStatus } = order;
  return { id, invoiceNo, invoiceRevision, orderNo, orderDate, customerSnapshot, saleDate, approvalDate,
    expectedDeliveryDate, dispatchDate, paymentTerms, creditDueDate, deliveryInstructions, notes,
    totalQuantity, totalAmountLkr, paidAmountLkr, outstandingAmountLkr, paymentStatus,
    paymentMethod, paymentDate, paymentReference, orderStatus, items: order.items.map(item => {
      const { machineId, brand, model, description, qty, unitPrice, lineTotalLkr, serialNumbers, warranty } = item;
      return { machineId, brand, model, description, qty, unitPrice, lineTotalLkr, serialNumbers, warranty };
    }) };
}

async function postedSales(order, session) {
  const rows = await Sale.find({ sourceOrderId: order.id, cancelled: { $ne: true } }).session(session).lean();
  const links = new Map(rows.map(row => [row.id, row]));
  if (rows.length !== order.items.length || order.items.some(item => links.get(item.saleId)?.sourceOrderLineId !== item.id)) {
    fail(409, 'Linked sales require reconciliation before this order can change.');
  }
  return rows;
}

async function postOrder(previous, order, rows, { session, audit, actor }) {
  const { changes, machines } = await checkSaleMovements(rows, order.items, session);
  if (order.items.some(item => item.frozenUnitCost === undefined)) {
    const rules = await store.getMachineOwnershipRules(session);
    const rate = numeric((await store.getGlobalConfig(session)).usdRate || 330, 'Exchange rate', { min: 0.01 });
    for (const item of order.items) {
      if (item.frozenUnitCost !== undefined) continue;
      const machine = machines.get(item.machineId) || await Machine.findOne({ id: item.machineId }).session(session).lean();
      if (!machine) fail(409, `Machine ${item.machineId} is no longer available.`);
      const rule = rules.find(row => row.globalMachineId === item.machineId || row.sourceSku === item.machineId);
      const a = rule?.anujayaProfitShare ?? 0.5;
      const g = rule?.globalProfitShare ?? 0.5;
      if (!Number.isFinite(a) || !Number.isFinite(g) || a < 0 || g < 0 || Math.abs(a + g - 1) > 1e-9) {
        fail(409, `Review the ownership shares for ${item.machineId} before posting.`);
      }
      Object.assign(item, {
        brand: machine.brand, model: machine.model, description: machine.name,
        frozenUnitCost: numeric(Number(machine.usdPrice ?? 0) * rate + Number(machine.taxLKR ?? 0), 'Frozen cost'),
        frozenExchangeRate: rate, ownershipCategory: rule?.ownershipCategory || 'SHARED',
        profitAllocation: g === 1 ? 'GLOBAL_100' : a === 1 ? 'ANUJAYA_100' : 'CONSORTIUM_50_50',
        anujayaProfitShare: a, globalProfitShare: g,
        sourceShipmentId: rule?.sourceShipmentId, sourceShipmentItemId: rule?.sourceShipmentItemId, sourceSku: rule?.sourceSku,
        saleId: `INV-${randomUUID()}`
      });
    }
  }
  const nextSales = paidSales(order);
  const oldIds = new Set(rows.map(row => row.id));
  const nextIds = new Set(nextSales.map(row => row.id));
  for (const row of rows) {
    if (!nextIds.has(row.id)) await Sale.updateOne({ _id: row._id }, { $set: { cancelled: true }, $inc: { __v: 1 } }, { session });
  }
  for (const row of nextSales) {
    if (oldIds.has(row.id)) {
      const { id, ...values } = row;
      await Sale.updateOne({ id }, { $set: values, $inc: { __v: 1 } }, { session, runValidators: true });
    } else {
      await Sale.create([row], { session });
      await audit('china.order.sale-created', { orderId: order.id, saleId: row.id, lineId: row.sourceOrderLineId });
    }
  }
  for (const change of changes) await audit('china.order.stock', { orderId: order.id, ...change });
  order.linkedSaleIds = [...nextIds];
  order.invoiceRevision = (previous.invoiceRevision || 0) + 1;
  await issueRevision(order, session, audit, actor);
}

async function issueRevision(order, session, audit, actor) {
  await InvoiceRevision.create([{ orderId: order.id, revision: order.invoiceRevision, snapshot: invoice(order), actor }], { session });
  await audit('china.order.invoice-revision', { orderId: order.id, invoiceNo: order.invoiceNo, revision: order.invoiceRevision });
}

function write(action, id, body, context) {
  const fields = {
    create: orderFields, edit: orderFields, revise: [...orderFields, 'dispatchDate'],
    approve: [...approvalFields, ...initialPaymentFields],
    cancel: ['reason'], delete: ['reason'], pay: paymentFields
  }[action];
  const clean = cleanFields(body, [...fields, ...(id ? ['revision'] : [])]);
  return mutate(Order, action, id, clean, context, async (previous, txn) => {
    const { session, audit, actor } = txn;
    const status = previous?.orderStatus;
    const valid = { edit: ['PENDING'], approve: ['PENDING'], revise: ['APPROVED'],
      cancel: ['PENDING', 'APPROVED'], delete: ['PENDING'], pay: ['APPROVED'] };
    if (previous && !valid[action]?.includes(status)) fail(409, 'This action is unavailable for the current order status.');
    let next;
    if (action === 'create' || action === 'edit' || action === 'revise') {
      const details = await orderDetails(clean, previous, session);
      if (action === 'create') {
        const orderId = randomUUID();
        next = { ...details, id: orderId, orderNo: `ORD-${details.orderDate.slice(0, 4)}-${orderId.toUpperCase()}`, orderStatus: 'PENDING' };
      } else if (action === 'edit') {
        next = details;
      } else {
        const dispatchDate = date(clean.dispatchDate ?? previous.dispatchDate, 'Dispatch date', false);
        const itemTerms = order => order.items.map(({ id, machineId, qty, unitPrice, serialNumbers }) => [id, machineId, qty, unitPrice, serialNumbers]);
        if (previous.dispatchDate && (dispatchDate !== previous.dispatchDate ||
            JSON.stringify(itemTerms(details)) !== JSON.stringify(itemTerms(previous)))) {
          fail(409, 'Dispatched orders require a verified return or correction before changing sale lines or dispatch date.');
        }
        if (details.orderDate !== previous.orderDate) fail(400, 'The original order date is frozen after approval.');
        if (dispatchDate && dispatchDate < previous.saleDate) fail(400, 'Dispatch date cannot precede the sale date.');
        next = { ...previous, ...details, dispatchDate,
          ...settlement(cents(details.totalAmountLkr, 'Order total'), previous.paymentHistory, 'CREDIT') };
        await postOrder(previous, next, await postedSales(previous, session), txn);
      }
    } else if (action === 'approve') {
      const dates = Object.fromEntries(approvalFields.slice(0, 4).map(key => [key, date(clean[key], key, ['approvalDate', 'saleDate'].includes(key))]));
      if (dates.approvalDate < previous.orderDate || dates.saleDate < previous.orderDate ||
          (dates.dispatchDate && dates.dispatchDate < dates.saleDate) || (dates.creditDueDate && dates.creditDueDate < dates.saleDate)) {
        fail(400, 'Approval and sale dates must follow the order date. Dispatch and credit due dates must follow the sale date.');
      }
      const total = cents(previous.totalAmountLkr, 'Order total');
      const warranties = clean.warranties ?? [];
      if (!Array.isArray(warranties) || warranties.length > previous.items.length) fail(400, 'Invalid warranty details.');
      const byLine = new Map();
      const lineIds = new Set(previous.items.map(item => item.id));
      for (const raw of warranties) {
        const { id, warranty } = cleanFields(raw, ['id', 'warranty']);
        if (!lineIds.has(id) || byLine.has(id)) fail(400, 'Unknown or repeated warranty line.');
        byLine.set(id, text(warranty, 'Warranty'));
      }
      const items = previous.items.map(item => ({ ...item, warranty: byLine.get(item.id) ?? item.warranty }));
      next = { ...previous, ...dates, items, approvedAt: new Date(), approvedBy: actor, orderStatus: 'APPROVED',
        paymentTerms: text(clean.paymentTerms, 'Payment terms'), approvalNotes: text(clean.approvalNotes, 'Approval notes'),
        invoiceNo: `INV-${previous.orderNo}`, ...settlement(total, initialPayments(clean, total, actor, 'CREDIT'), 'CREDIT') };
      await postOrder(previous, next, [], txn);
    } else if (action === 'pay') {
      const entry = payment(Object.fromEntries(paymentFields.map(key => [key, clean[key]])), actor);
      const total = cents(previous.totalAmountLkr, 'Order total');
      const balances = settlement(total, [...previous.paymentHistory, entry], 'CREDIT');
      next = { ...previous, ...balances, invoiceRevision: previous.invoiceRevision + 1 };
      await postedSales(previous, session);
      for (const row of paidSales(next)) {
        await Sale.updateOne({ id: row.id }, { $set: { paidAmount: row.paidAmount, payment: row.payment, paymentStatus: row.paymentStatus },
          $inc: { __v: 1 } }, { session });
      }
      await issueRevision(next, session, audit, actor);
    } else {
      const reason = text(clean.reason, 'Cancellation reason', true);
      next = { orderStatus: action === 'delete' ? 'DELETED' : 'CANCELLED',
        cancellationReason: reason, cancelledAt: new Date(), cancelledBy: actor };
      if (status === 'APPROVED') {
        if (previous.dispatchDate || previous.paidAmountLkr > 0) {
          fail(409, 'A verified physical return or financial reversal is required before cancelling this order.');
        }
        const rows = await postedSales(previous, session);
        const { changes } = await checkSaleMovements(rows, [], session);
        await Sale.updateMany({ _id: { $in: rows.map(row => row._id) } },
          { $set: { cancelled: true }, $inc: { __v: 1 } }, { session });
        for (const change of changes) await audit('china.order.stock', { orderId: id, ...change });
        Object.assign(next, { outstandingAmountLkr: 0, invoiceRevision: previous.invoiceRevision + 1 });
        await issueRevision({ ...previous, ...next }, session, audit, actor);
      }
    }
    const after = { ...previous, ...next };
    const auditValues = order => order && ({
      status: order.orderStatus, total: order.totalAmountLkr, paid: order.paidAmountLkr,
      items: order.items.map(({ id, machineId, qty, unitPrice }) => ({ id, machineId, qty, unitPrice })),
      invoiceRevision: order.invoiceRevision
    });
    const recognized = order => order?.orderStatus === 'APPROVED' ? order.totalAmountLkr : 0;
    await audit(`china.order.${action}`, { orderId: id || next.id, before: auditValues(previous), after: auditValues(after),
      revenueDeltaLkr: Number((recognized(after) - recognized(previous)).toFixed(2)) });
    // Keep server-owned identity and timestamps outside the update payload.
    if (previous) {
      const { _id, __v, revision, createdAt, updatedAt, ...values } = next;
      return values;
    }
    return next;
  });
}

function list(query = {}, includeDeleted = false) {
  const filter = includeDeleted ? {} : { orderStatus: { $ne: 'DELETED' } };
  const status = text(query.orderStatus, 'Order status');
  if (status && ['PENDING', 'APPROVED', 'CANCELLED'].includes(status)) filter.orderStatus = status;
  if (query.customerId) filter.customerId = text(query.customerId, 'Customer ID');
  range(query, 'orderDate', filter);
  search(query, ['orderNo', 'invoiceNo', 'customerSnapshot.name', 'customerSnapshot.phone', 'customerSnapshot.businessName'], filter);
  return Order.find(filter).sort({ orderDate: -1, createdAt: -1 }).lean();
}

module.exports = { write, list, invoice, allocatePayments };
