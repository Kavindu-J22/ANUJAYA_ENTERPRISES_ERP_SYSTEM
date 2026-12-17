const { randomUUID } = require('node:crypto');
const Expense = require('../models/ChinaOperationalExpense');
const Shipment = require('../models/ChinaShipment');
const Machine = require('../models/GlobalMachine');
const Order = require('../models/ChinaCustomerOrder');
const { cleanFields, fail, lockChinaCosts } = require('./integrity');
const { text, date, cents, paymentFields, payment, initialPaymentFields, initialPayments,
  settlement, mutate, range, search } = require('./chinaTransactions');

const textFields = ['category', 'title', 'description', 'payee', 'costReference', 'notes', 'shipmentId', 'relatedOrderId', 'relatedMachineId'];
const fields = [...textFields, 'expenseDate', 'amountLkr', 'allocationScope', 'anujayaPercent', 'globalPercent'];
const fixedAllocations = { ANUJAYA: 10000, GLOBAL: 0 };

function allocation(body, amount) {
  const scope = body.allocationScope;
  if (scope === 'UNALLOCATED') return {
    allocationScope: scope, anujayaExpenseShare: null, globalExpenseShare: null,
    anujayaExpenseLkr: 0, globalExpenseLkr: 0
  };
  let basisPoints;
  if (scope === 'SHARED' || scope === 'CUSTOM') {
    basisPoints = cents(body.anujayaPercent, 'Anujaya percentage');
    if (basisPoints + cents(body.globalPercent, 'Global percentage') !== 10000 ||
        (scope === 'SHARED' && (basisPoints === 0 || basisPoints === 10000))) {
      fail(400, 'Enter the verified partner percentages totaling 100%. Shared expenses require both partners.');
    }
  } else if (Object.hasOwn(fixedAllocations, scope)) {
    basisPoints = fixedAllocations[scope];
  } else {
    fail(400, 'Select an expense allocation.');
  }
  const a = Number((BigInt(amount) * BigInt(basisPoints) + 5000n) / 10000n);
  return {
    allocationScope: scope, anujayaExpenseShare: basisPoints / 10000, globalExpenseShare: (10000 - basisPoints) / 10000,
    anujayaExpenseLkr: a / 100, globalExpenseLkr: (amount - a) / 100
  };
}

function matchesShipmentCost(expense, history, shipmentId, row) {
  const references = new Set([expense.costReference, ...history.map(entry => entry.paymentReference)]
    .filter(Boolean).map(value => value.trim().toLowerCase()));
  const sameReference = [row.reference, row.trxId].some(value => value && references.has(value.trim().toLowerCase()));
  const sameDescription = shipmentId === expense.shipmentId && row.description &&
    [expense.title, expense.description].some(value => value.toLowerCase() === row.description.trim().toLowerCase()) &&
    [row.actualLkr, row.estimatedLkr].includes(expense.amountLkr);
  return sameReference || sameDescription;
}

async function ensureShipmentCostDistinct(shipmentId, row, session) {
  const expenses = await Expense.find({ status: 'ACTIVE' }).session(session).lean();
  if (expenses.some(expense => matchesShipmentCost(expense, expense.paymentHistory, shipmentId, row))) {
    fail(409, 'This shipment cost matches an active operational expense. Review the existing expense before posting.');
  }
}

async function distinctCost(expense, history, session) {
  const references = [expense.costReference, ...history.map(row => row.paymentReference)].filter(Boolean);
  if (!expense.shipmentId && references.length === 0) return;
  const shipments = await Shipment.find(expense.shipmentId && !references.length ? { id: expense.shipmentId } : {})
    .select('id supplierPayments customsExpenses').session(session).lean();
  for (const shipment of shipments) {
    const transactions = [...(shipment.supplierPayments || []), ...(shipment.customsExpenses || [])];
    for (const row of transactions) {
      if (matchesShipmentCost(expense, history, shipment.id, row)) {
        fail(409, 'This cost matches an existing customs or supplier transaction.');
      }
    }
  }
}

function auditValues(record) {
  if (!record) return null;
  const { expenseDate, amountLkr, paidAmountLkr, allocationScope, anujayaExpenseLkr, globalExpenseLkr, status } = record;
  return { expenseDate, amountLkr, paidAmountLkr, allocationScope, anujayaExpenseLkr, globalExpenseLkr, status };
}

function write(action, id, body, context) {
  const allowed = {
    create: [...fields, ...initialPaymentFields], edit: fields,
    pay: paymentFields, void: ['reason'], restore: []
  }[action];
  const clean = cleanFields(body, [...allowed, ...(id ? ['revision'] : [])]);
  return mutate(Expense, action, id, clean, context, async (previous, { session, audit, actor }) => {
    if (previous && previous.status !== (action === 'restore' ? 'VOID' : 'ACTIVE')) {
      fail(409, 'This action is unavailable for the current expense status.');
    }
    await lockChinaCosts(session);
    let next;
    let paymentId;
    if (action === 'void') {
      next = { status: 'VOID', voidedAt: new Date(), voidedBy: actor, voidReason: text(clean.reason, 'Void reason', true) };
    } else if (action === 'restore') {
      await distinctCost(previous, previous.paymentHistory, session);
      next = { status: 'ACTIVE' };
    } else if (action === 'pay') {
      const entry = payment(Object.fromEntries(paymentFields.map(key => [key, clean[key]])), actor);
      paymentId = entry.id;
      const history = [...previous.paymentHistory, entry];
      next = settlement(cents(previous.amountLkr, 'Expense amount'), history, 'UNPAID');
      await distinctCost(previous, [entry], session);
    } else {
      const expense = Object.fromEntries(textFields.map(key => [key, text(clean[key], key, ['category', 'title'].includes(key))]));
      const expenseDate = date(clean.expenseDate, 'Expense date');
      const amount = cents(clean.amountLkr, 'Expense amount', 0.01);
      for (const [key, model] of [['shipmentId', Shipment], ['relatedOrderId', Order], ['relatedMachineId', Machine]]) {
        if (expense[key] && expense[key] !== previous?.[key] && !await model.exists({ id: expense[key] }).session(session)) {
          fail(400, `Unknown ${key}.`);
        }
      }
      const history = previous?.paymentHistory ?? initialPayments(clean, amount, actor, 'UNPAID');
      next = { ...expense, expenseDate, amountLkr: amount / 100, ...allocation(clean, amount),
        ...settlement(amount, history, 'UNPAID'), status: 'ACTIVE' };
      if (!previous) {
        next.id = randomUUID();
        next.expenseNo = `EXP-${expenseDate.slice(0, 4)}-${next.id.toUpperCase()}`;
      }
      await distinctCost(next, history, session);
    }
    await audit(`china.expense.${action}`, { expenseId: id || next.id, paymentId,
      before: auditValues(previous), after: auditValues({ ...previous, ...next }),
      amountDeltaLkr: Number(((next.status === 'VOID' ? 0 : next.amountLkr ?? previous.amountLkr) -
        (previous?.status === 'ACTIVE' ? previous.amountLkr : 0)).toFixed(2)) });
    return next;
  });
}

function filters(query) {
  const filter = {};
  for (const field of ['category', 'shipmentId', 'paymentStatus', 'allocationScope', 'status']) {
    if (query[field]) filter[field] = text(query[field], field);
  }
  search(query, ['expenseNo', 'title', 'description', 'payee', 'category', 'costReference'], filter);
  return filter;
}

function list(query = {}) {
  const filter = filters(query);
  range(query, 'expenseDate', filter);
  return Expense.find(filter).sort({ expenseDate: -1, expenseNo: 1 }).lean();
}

module.exports = { write, list, ensureShipmentCostDistinct };
