const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { classifyDatabaseError, databaseUnavailable } = require('../config/db');

const round = value => Math.round(value * 10) / 10;
const errorName = error => /^[A-Za-z]{1,64}(?:Error|Exception)$/.test(error?.name) || error?.name === 'Error'
  ? error.name : undefined;
const labels = ['TransientTransactionError', 'UnknownTransactionCommitResult', 'RetryableWriteError',
  'NoWritesPerformed', 'ResetPool', 'InterruptInUseConnections'];
const rentalReads = new Set(['/local/rental-ledger', '/local/customers', '/local/payments', '/local/config', '/alerts/overview']);

function beginRequest(req, res, next) {
  const requestId = randomUUID();
  const started = performance.now();
  const timingsMs = {};
  let operation = 'database.availability';
  let stageStarted = started;
  const trace = {
    stage(nextOperation) {
      const now = performance.now();
      timingsMs[operation] = round((timingsMs[operation] || 0) + now - stageStarted);
      operation = nextOperation;
      stageStarted = now;
    },
    get operation() { return operation; }
  };
  if (req.method === 'GET' && rentalReads.has(req.path)) {
    const route = req.path;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(17000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const measurements = {};
    const counts = {};
    const addDuration = (name, start) => {
      measurements[name] = (measurements[name] || 0) + performance.now() - start;
    };
    Object.assign(trace, {
      counts,
      readOptions: { signal, maxTimeMS: 15000 },
      async measure(name, read) {
        const start = performance.now();
        try {
          signal.throwIfAborted();
          return await read();
        } catch (error) {
          trace.failedOperation ||= name;
          if (deadline.aborted && !controller.signal.aborted) {
            throw Object.assign(new Error('Rental read deadline exceeded.', { cause: error }), { status: 504 });
          }
          throw error;
        } finally {
          addDuration(name, start);
        }
      },
      measureSync(name, work) {
        const start = performance.now();
        try {
          return work();
        } catch (error) {
          trace.failedOperation ||= name;
          throw error;
        } finally {
          addDuration(name, start);
        }
      }
    });
    const finish = closed => {
      trace.stage('response.finish');
      console.info(JSON.stringify({
        event: 'api.rental_read',
        requestId,
        route,
        status: closed && !res.headersSent ? 499 : res.statusCode,
        headersSent: res.headersSent,
        closed,
        deadlineExceeded: deadline.aborted,
        durationMs: round(performance.now() - started),
        timingsMs,
        workMs: Object.fromEntries(Object.entries(measurements).map(([key, value]) => [key, round(value)])),
        counts,
        jsonBytes: trace.jsonBytes
      }));
      controller.abort();
    };
    res.once('finish', () => finish(false));
    res.once('close', () => { if (!res.writableFinished) finish(true); });
  }
  res.locals.diagnostics = trace;
  res.locals.logFailure = (error, status, category) => {
    const failedOperation = trace.failedOperation || operation;
    trace.stage('response');
    console.warn(JSON.stringify({
      event: 'api.request_failed',
      requestId,
      method: req.method,
      route: req.path === '/local/machines' ? '/local/machines' : req.route?.path,
      status,
      category,
      operation: failedOperation,
      durationMs: round(performance.now() - started),
      timingsMs,
      errorName: errorName(error),
      mongoCode: Number.isInteger(error.code) ? error.code : undefined,
      causeName: errorName(error.cause),
      causeCode: Number.isInteger(error.cause?.code) ? error.cause.code : undefined,
      cleanupErrorName: errorName(trace.cleanupError),
      errorLabels: labels.filter(label => error.hasErrorLabel?.(label))
    }));
  };
  res.set('X-Request-Id', requestId);
  if (req.method === 'GET' && req.path === '/local/machines') {
    res.on('finish', () => {
      if (res.statusCode !== 200) return;
      trace.stage('response.finish');
      console.info(JSON.stringify({
        event: 'api.local_machines_snapshot',
        requestId,
        durationMs: round(performance.now() - started),
        timingsMs
      }));
    });
    res.on('close', () => {
      if (res.writableFinished) return;
      console.warn(JSON.stringify({
        event: 'api.request_connection_closed',
        requestId,
        route: '/local/machines',
        operation,
        durationMs: round(performance.now() - started)
      }));
    });
  }
  next();
}

function sendRentalRead(res, value) {
  const trace = res.locals.diagnostics;
  if (res.destroyed) return;
  if (trace.readOptions.signal.aborted) {
    throw Object.assign(new Error('Rental response deadline exceeded.'), { status: 504 });
  }
  trace.stage('response.serialize');
  const json = trace.measureSync('response.json', () => JSON.stringify(value));
  trace.jsonBytes = Buffer.byteLength(json);
  trace.stage('response.flush');
  return res.type('json').send(json);
}

function respondError(res, error, fallback = 500) {
  const trace = res.locals.diagnostics;
  const operation = trace?.failedOperation || trace?.operation;
  const database = classifyDatabaseError(error, operation);
  const invalidRecord = ['ValidationError', 'CastError', 'StrictModeError', 'LocalInventoryRecordError'].includes(error.name);
  const unexpected = /^(TypeError|ReferenceError|SyntaxError|RangeError|Mongo.*Error)$/.test(error.name);
  const status = database?.status || error.status || (error.code === 11000 ? 409 :
    invalidRecord ? (res.req.method === 'GET' ? 500 : 400) : unexpected ? 500 : fallback);
  const category = database?.category || (invalidRecord ? 'INVALID_RECORD' :
    error.code === 20 ? 'DATABASE_OPERATION_UNSUPPORTED' :
      operation === 'auth.AdminAuth.findOne' ? 'AUTHENTICATION_LOOKUP_FAILED' :
        status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_REJECTED');
  res.locals.logFailure?.(error, status, category);
  const message = status === 503 ? databaseUnavailable().message
    : status === 504 ? 'The database operation timed out. Please try again shortly.'
      : status === 499 ? 'The request was cancelled.'
        : error.code === 11000 ? 'This identifier is already in use.'
          : status >= 500 ? 'Unable to complete this operation.' : error.message;
  if (!res.destroyed) return res.status(status).json({ success: false, message, requestId: res.get('X-Request-Id') });
}

module.exports = { beginRequest, respondError, sendRentalRead };
