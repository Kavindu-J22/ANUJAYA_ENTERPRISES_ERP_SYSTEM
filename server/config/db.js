const mongoose = require('mongoose');

mongoose.set('bufferCommands', false);
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const unavailableMessage = 'The authoritative database is unavailable. Please try again shortly.';
let retryTimer;
let connecting;

function isMongoConnected() {
  return mongoose.connection.readyState === 1;
}

function databaseUnavailable() {
  return Object.assign(new Error(unavailableMessage), { status: 503 });
}

function classifyDatabaseError(error, operation) {
  const { name, code } = error;
  const failure = (status, category) => ({ status, category });
  if (name === 'AbortError') return failure(499, 'REQUEST_CANCELLED');
  if (['MongoServerSelectionError', 'MongooseServerSelectionError', 'MongoStalePrimaryError'].includes(name)) {
    return failure(503, 'DATABASE_SERVER_SELECTION');
  }
  const causeName = error.cause?.name;
  const poolErrors = ['WaitQueueTimeoutError', 'MongoWaitQueueTimeoutError', 'MongoPoolClearedError', 'PoolClearedError', 'PoolClosedError'];
  if (poolErrors.includes(name) || poolErrors.includes(causeName)) return failure(503, 'DATABASE_POOL_UNAVAILABLE');
  if (code === 50 || error.cause?.code === 50) {
    return failure(504, operation === 'transaction.complete' ? 'DATABASE_TRANSACTION_TIMEOUT' : 'DATABASE_QUERY_TIMEOUT');
  }
  if (code === 290 || name === 'MongoOperationTimeoutError') {
    const transactionTimeout = code === 290 || /^(session\.|transaction\.)/.test(operation || '') ||
      error.message === 'Timed out during withTransaction';
    return failure(504, transactionTimeout ? 'DATABASE_TRANSACTION_TIMEOUT' : 'DATABASE_OPERATION_TIMEOUT');
  }
  if (error.hasErrorLabel?.('UnknownTransactionCommitResult') || name === 'MongoWriteConcernError' || code === 64) {
    return failure(503, 'DATABASE_WRITE_RESULT_UNCERTAIN');
  }
  if (error.hasErrorLabel?.('TransientTransactionError')) return failure(503, 'DATABASE_TRANSACTION_RETRYABLE');
  if (error.status === 503 || ['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoNotConnectedError',
    'MongoTopologyClosedError', 'MongoServerClosedError'].includes(name) ||
    [91, 10107, 11600, 11602, 13435].includes(code) ||
    (name === 'MongooseError' && !isMongoConnected() && error.message?.includes('bufferCommands = false'))) {
    return failure(503, 'DATABASE_UNAVAILABLE');
  }
  return null;
}

async function connectDB({ retry = false } = {}) {
  if (isMongoConnected()) return true;
  const uri = process.env.MONGO_URI?.trim();
  if (!uri) {
    console.warn('[Database] MONGO_URI is required.');
    return false;
  }
  if (!connecting) {
    connecting = mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
      // Full customer histories are retained. Compress BSON messages on the
      // database connection to reduce transfer cost on remote replica sets.
      compressors: ['zlib'],
      zlibCompressionLevel: 1,
      writeConcern: { w: 'majority' }
    }).then(() => true).catch(() => {
      console.warn('[Database] Unable to establish MongoDB connection.');
      if (retry) {
        retryTimer = setTimeout(() => connectDB({ retry }), 5000);
        retryTimer.unref();
      }
      return false;
    }).finally(() => { connecting = undefined; });
  }
  return connecting;
}

mongoose.connection.on('connected', () => {
  clearTimeout(retryTimer);
  console.info('[Database] MongoDB connected.');
});
mongoose.connection.on('disconnected', () => console.warn('[Database] MongoDB disconnected.'));
mongoose.connection.on('error', () => console.warn('[Database] MongoDB connection error.'));

async function getDbStatus() {
  let connected = isMongoConnected();
  if (connected) {
    try {
      const hello = await mongoose.connection.db.admin().command({ hello: 1 }, { timeoutMS: 2500 });
      connected = hello.isWritablePrimary === true && Boolean(hello.setName || hello.msg === 'isdbgrid');
    } catch {
      connected = false;
    }
  }
  return { connected, database: 'MongoDB' };
}

module.exports = { connectDB, getDbStatus, isMongoConnected, databaseUnavailable, classifyDatabaseError };
