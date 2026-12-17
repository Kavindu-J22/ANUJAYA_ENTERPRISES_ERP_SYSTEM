const { randomUUID } = require('node:crypto');
const { cleanFields, fail, numeric, runMutation } = require('./integrity');
const { methods } = require('../models/chinaPayment');

function text(value, field, required = false) {
  if (value === undefined) value = '';
  if (typeof value !== 'string' || value.length > 2000 || (required && !value.trim())) {
    fail(400, `${field} requires valid text.`);
  }
  return value.trim();
}

function date(value, field, required = true) {
  const day = text(value, field, required);
  if (!day && !required) return '';
  const parsed = new Date(day);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== day) {
    fail(400, `${field} must be a valid calendar date.`);
  }
  return day;
}

function cents(value, field, min = 0) {
  const amount = numeric(value, field, { min });
  const scaled = amount * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > Math.min(0.001, Math.max(1, scaled) * Number.EPSILON * 4)) {
    fail(400, `${field} must have at most two decimal places and be within the supported range.`);
  }
  return rounded;
}

function paymentStatus(total, paid, unpaid) {
  return paid === total ? 'PAID' : paid ? 'PARTIAL' : unpaid;
}

const paymentFields = ['amountLkr', 'paymentMethod', 'paymentDate', 'paymentReference', 'notes'];

function payment(input, actor) {
  const row = cleanFields(input, paymentFields);
  const method = text(row.paymentMethod, 'Payment method', true);
  if (!methods.includes(method)) fail(400, 'Select a valid payment method.');
  return {
    id: randomUUID(), amountLkr: cents(row.amountLkr, 'Payment amount', 0.01) / 100,
    paymentMethod: method, paymentDate: date(row.paymentDate, 'Payment date'),
    paymentReference: text(row.paymentReference, 'Payment reference'),
    notes: text(row.notes, 'Payment notes'), actor, recordedAt: new Date()
  };
}

function initialPayments(body, total, actor, unpaid) {
  const amount = cents(body.paidAmountLkr, 'Paid amount');
  if (amount > total || body.paymentStatus !== paymentStatus(total, amount, unpaid)) {
    fail(400, 'Paid amount does not match the selected payment status and total.');
  }
  if (!amount) {
    if (body.paymentMethod && body.paymentMethod !== 'Not yet paid' || body.paymentDate || body.paymentReference) {
      fail(400, 'Leave payment details empty when no payment has been received.');
    }
    return [];
  }
  const { paymentDate, paymentReference, paymentMethod } = body;
  return [payment({ amountLkr: amount / 100, paymentMethod, paymentDate, paymentReference }, actor)];
}

function settlement(total, history, unpaid) {
  const paid = history.reduce((sum, row) => sum + cents(row.amountLkr, 'Payment amount'), 0);
  if (paid > total) fail(409, 'The total is below the amount already paid. A financial correction is required.');
  const latest = history.at(-1);
  return {
    paymentHistory: history, paidAmountLkr: paid / 100, outstandingAmountLkr: (total - paid) / 100,
    paymentStatus: paymentStatus(total, paid, unpaid),
    paymentMethod: latest?.paymentMethod || 'Not yet paid',
    paymentDate: latest?.paymentDate || '', paymentReference: latest?.paymentReference || ''
  };
}

const initialPaymentFields = ['paymentStatus', 'paidAmountLkr', 'paymentMethod', 'paymentDate', 'paymentReference'];

function mutate(Model, action, id, body, context, work) {
  return runMutation(`${Model.modelName}:${action}:${id || ''}`, body, context, async (session, audit) => {
    const previous = id ? await Model.findOne({ id }).session(session).lean() : null;
    if (id && !previous) fail(404, 'Record not found.');
    if (previous && body.revision !== previous.revision) fail(409, 'This record changed. Refresh it before retrying.');
    const actor = context.actor;
    const values = await work(previous, { session, audit, actor });
    if (previous) {
      const updated = await Model.findOneAndUpdate({ id, revision: previous.revision },
        { $set: { ...values, updatedBy: actor }, $inc: { revision: 1 } },
        { session, returnDocument: 'after', runValidators: true }).lean();
      if (!updated) fail(409, 'This record changed. Refresh it before retrying.');
      return updated;
    }
    const [created] = await Model.create([{ ...values, createdBy: actor, updatedBy: actor, revision: 0 }], { session });
    return created.toObject();
  }, {
    requireKey: true,
    replay: (recordId, session) => Model.findOne({ id: recordId }).session(session || null).lean()
  });
}

function range(query, field, filter) {
  const start = query.start ? date(query.start, 'Start date') : '';
  const end = query.end ? date(query.end, 'End date') : '';
  if (start && end && end < start) fail(400, 'End date must be on or after the start date.');
  if (start || end) filter[field] = { ...(start && { $gte: start }), ...(end && { $lte: end }) };
  return { start, end };
}

function search(query, fields, filter) {
  const term = text(query.search, 'Search').slice(0, 160);
  if (!term) return;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  filter.$or = fields.map(field => ({ [field]: { $regex: escaped, $options: 'i' } }));
}

module.exports = { text, date, cents, paymentStatus, paymentFields, payment, initialPayments,
  initialPaymentFields, settlement, mutate, range, search };
