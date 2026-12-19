const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { classifyDatabaseError, databaseUnavailable } = require('../config/db');

const round = value => Math.round(value * 10) / 10;
const errorName = error => /^[A-Za-z]{1,64}(?:Error|Exception)$/.test(error?.name) || error?.name === 'Error'
  ? error.name : undefined;
const labels = ['TransientTransactionError', 'UnknownTransactionCommitResult', 'RetryableWriteError',
  'NoWritesPerformed', 'ResetPool', 'InterruptInUseConnections'];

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
  return res.status(status).json({ success: false, message, requestId: res.get('X-Request-Id') });
}

module.exports = { beginRequest, respondError };
