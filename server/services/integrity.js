const mongoose = require('mongoose');
const { createHash, randomUUID } = require('node:crypto');
const { databaseUnavailable, isMongoConnected } = require('../config/db');

const Record = mongoose.model('IntegrityRecord', new mongoose.Schema({
  _id: String,
  kind: String,
  actor: String,
  operationId: String,
  fingerprint: String,
  result: mongoose.Schema.Types.Mixed,
  movement: mongoose.Schema.Types.Mixed,
  revision: Number,
  at: Date
}, { versionKey: false }));

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function numeric(value, field, { min = 0, integer = false } = {}) {
  const number = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value) : value;
  if (!Number.isFinite(number) || number < min || (integer && !Number.isSafeInteger(number))) {
    fail(400, `${field} must be ${integer ? 'a whole number' : 'a finite number'} of at least ${min}.`);
  }
  return number;
}

function cleanFields(data, fields) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'Expected an object.');
  const clean = {};
  for (const [key, value] of Object.entries(data)) {
    if (fields.includes(key)) clean[key] = value;
    else if (!['_id', '__v', 'createdAt', 'updatedAt'].includes(key)) fail(400, `Unexpected field: ${key}`);
  }
  return clean;
}

function modelFields(model, data, excluded = []) {
  const fields = [...new Set(Object.keys(model.schema.paths).map(path => path.split('.')[0]))]
    .filter(key => !['_id', '__v', 'createdAt', 'updatedAt', ...excluded].includes(key));
  const clean = cleanFields(data, fields);
  for (const [key, value] of Object.entries(clean)) {
    if (model.schema.path(key)?.instance === 'Number' && value !== null) clean[key] = numeric(value, key, {
      min: /balance/i.test(key) ? -Infinity : 0
    });
    else if (model.schema.path(key)?.instance === 'Number' && !['anujayaProfitShare', 'globalProfitShare'].includes(key)) {
      fail(400, `${key} requires a number.`);
    }
  }
  return clean;
}

async function withSession(work, trace, options) {
  trace?.stage('session.availability');
  if (!isMongoConnected()) throw databaseUnavailable();
  trace?.stage('session.start');
  const session = await mongoose.startSession(options);
  try {
    return await work(session);
  } catch (error) {
    if (trace) trace.failedOperation = trace.operation;
    throw error;
  } finally {
    trace?.stage('session.end');
    try {
      await session.endSession();
    } catch (error) {
      if (!trace?.failedOperation) throw error;
      trace.cleanupError = error;
    }
    trace?.stage('response');
  }
}

const snapshotBudgetMs = 15000;

function transaction(work, trace) {
  return withSession(session => {
    trace?.stage('transaction.start');
    const execute = trace ? async () => {
      const result = await work(session);
      trace.stage('transaction.complete');
      return result;
    } : () => work(session);
    return session.withTransaction(execute, {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      readPreference: 'primary',
      timeoutMS: snapshotBudgetMs
    });
  }, trace);
}

function readInventorySnapshot(work, trace) {
  // Both sequential reads share the session's atClusterTime. Avoid inheriting
  // the driver's transaction timeout context on multi-batch read cursors.
  return withSession(async session => {
    const signal = AbortSignal.timeout(snapshotBudgetMs);
    try {
      const result = await work(session, { signal, maxTimeMS: snapshotBudgetMs });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) {
        throw new mongoose.mongo.MongoOperationTimeoutError('Inventory snapshot deadline exceeded.', { cause: error });
      }
      throw error;
    }
  }, trace, { snapshot: true });
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

async function runMutation(scope, payload, context, work, { requireKey = false, replay: loadResult } = {}) {
  const { key, actor = 'system', trace } = context || {};
  if ((key !== undefined || requireKey) &&
      (typeof key !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key))) {
    fail(400, 'A UUID v4 Idempotency-Key is required.');
  }
  const operationId = key || randomUUID();
  const id = `request:${scope}:${operationId}`;
  const fingerprint = createHash('sha256').update(stableJson(payload)).digest('hex');
  const replay = async (saved, session) => {
    if (saved.actor !== actor || saved.fingerprint !== fingerprint) {
      fail(409, 'The operation identifier was already used for a different request.');
    }
    return loadResult ? (await loadResult(saved.result, session)) ?? fail(409, 'This operation was already committed.') : saved.result;
  };
  try {
    return await transaction(async session => {
      if (key) {
        trace?.stage('idempotency.lookup');
        const existing = await Record.findById(id).session(session).lean();
        if (existing) return replay(existing, session);
      }
      const audit = async (kind, movement) => {
        const previous = trace?.operation;
        trace?.stage('audit.write');
        await Record.create([{ _id: randomUUID(), kind, actor, operationId, movement, at: new Date() }], { session });
        if (previous) trace.stage(previous);
      };
      trace?.stage('mutation.work');
      const result = await work(session, audit);
      if (key) {
        // Keep the durable claim and result in the same commit as the business mutation.
        trace?.stage('idempotency.record');
        await Record.create([{ _id: id, kind: 'request', actor, operationId, fingerprint, result: loadResult ? result.id : result, at: new Date() }], { session });
      }
      return result;
    }, trace);
  } catch (error) {
    if (key && error.code === 11000) {
      const existing = await Record.findById(id).lean();
      if (existing) return replay(existing);
    }
    throw error;
  }
}

async function lockRecord(id, session, message) {
  try {
    await Record.updateOne({ _id: id }, { $inc: { revision: 1 } }, { upsert: true, session });
  } catch (error) {
    if (error.code === 11000) fail(409, message);
    throw error;
  }
}

const lockLocalInventory = session => lockRecord('lock:local-inventory', session, 'Inventory changed concurrently. Please retry.');
const lockChinaCosts = session => lockRecord('lock:china-costs', session, 'China costs changed concurrently. Please retry.');

function getAuditEvents(limit) {
  return Record.find({ movement: { $exists: true } }).sort({ at: -1 }).limit(limit).lean();
}

module.exports = { getAuditEvents, fail, numeric, cleanFields, modelFields, transaction, readInventorySnapshot, runMutation, lockLocalInventory, lockChinaCosts };
