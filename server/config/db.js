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

function isDatabaseError(error) {
  return !isMongoConnected() || error.status === 503 ||
    ['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError',
      'MongooseServerSelectionError', 'MongoNotConnectedError', 'MongoTopologyClosedError',
      'MongoWriteConcernError', 'MongoOperationTimeoutError', 'MongoPoolClearedError', 'MongoExpiredSessionError'].includes(error.name) ||
    [20, 64, 91, 10107, 11600, 11602, 13435].includes(error.code) ||
    error.hasErrorLabel?.('UnknownTransactionCommitResult');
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

module.exports = { connectDB, getDbStatus, isMongoConnected, databaseUnavailable, isDatabaseError };
