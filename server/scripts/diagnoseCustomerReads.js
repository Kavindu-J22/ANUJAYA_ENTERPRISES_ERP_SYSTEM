// Read-only diagnostics for the configured database. Prints aggregate measurements only.
const { MongoClient, BSON } = require('mongoose').mongo;
const { performance } = require('node:perf_hooks');

const uri = process.env.MONGO_URI?.trim();
const deadline = AbortSignal.timeout(90000);
let client;

function planStages(plan, stages = []) {
  if (!plan || typeof plan !== 'object') return stages;
  if (typeof plan.stage === 'string') stages.push(plan.stage);
  for (const value of Object.values(plan)) {
    if (value && typeof value === 'object') planStages(value, stages);
  }
  return stages;
}

async function report(name, work) {
  try {
    deadline.throwIfAborted();
    console.log(JSON.stringify({ name, ...await work() }));
  } catch (error) {
    console.log(JSON.stringify({ name, errorName: error.name, mongoCode: Number.isInteger(error.code) ? error.code : undefined }));
  }
}

async function run() {
  if (!uri) throw new Error('MONGO_URI must be configured.');
  client = new MongoClient(uri, {
    compressors: ['zlib'], zlibCompressionLevel: 1,
    serverSelectionTimeoutMS: 5000, monitorCommands: true
  });
  await client.connect();
  const db = client.db();
  const customers = db.collection('localcustomers');
  const options = { maxTimeMS: 10000, signal: deadline };
  await report('collection', async () => {
    const [stats] = await customers.aggregate([
      { $project: {
        bytes: { $bsonSize: '$$ROOT' },
        rentals: { $cond: [{ $isArray: '$rentals' }, '$rentals', []] }
      } },
      { $group: {
        _id: null, documents: { $sum: 1 }, totalBsonBytes: { $sum: '$bytes' },
        averageBsonBytes: { $avg: '$bytes' }, maxBsonBytes: { $max: '$bytes' },
        rentalCount: { $sum: { $size: '$rentals' } },
        maxRentals: { $max: { $size: '$rentals' } },
        activeRentals: { $sum: { $size: { $filter: { input: '$rentals', as: 'r', cond: { $eq: ['$$r.status', 'Active'] } } } } },
        returnedRentals: { $sum: { $size: { $filter: { input: '$rentals', as: 'r', cond: { $eq: ['$$r.status', 'Returned'] } } } } }
      } }
    ], options).toArray();
    const { _id, ...counts } = stats || {};
    return counts;
  });
  await report('indexes', async () => ({
    indexes: (await customers.listIndexes({ signal: deadline }).toArray())
      .map(index => ({ name: index.name, keys: Object.keys(index.key), unique: Boolean(index.unique) }))
  }));
  await report('executionPlan', async () => {
    const explain = await customers.find({}, { ...options, sort: { createdAt: 1, _id: 1 } }).explain('executionStats');
    return {
      stages: planStages(explain.queryPlanner.winningPlan),
      documentsExamined: explain.executionStats.totalDocsExamined,
      keysExamined: explain.executionStats.totalKeysExamined,
      serverExecutionMs: explain.executionStats.executionTimeMillis
    };
  });
  let batches = 0;
  let commandMs = 0;
  let poolWaitMs = 0;
  client.on('commandSucceeded', event => {
    if (['find', 'getMore'].includes(event.commandName)) {
      batches++;
      commandMs += event.duration;
    }
  });
  client.on('connectionCheckedOut', event => { poolWaitMs += event.durationMS || 0; });
  await report('completeCustomerRead', async () => {
    const session = client.startSession({ snapshot: true });
    const started = performance.now();
    const cursor = customers.find({}, {
      sort: { createdAt: 1, _id: 1 }, batchSize: 1000, session,
      maxTimeMS: 40000, signal: AbortSignal.any([deadline, AbortSignal.timeout(45000)])
    });
    try {
      let documents = 0;
      let rentalCount = 0;
      let bsonBytes = 0;
      let firstDocumentMs;
      for await (const customer of cursor) {
        firstDocumentMs ??= Math.round(performance.now() - started);
        documents++;
        rentalCount += Array.isArray(customer.rentals) ? customer.rentals.length : 0;
        bsonBytes += BSON.calculateObjectSize(customer);
      }
      return { documents, rentalCount, bsonBytes, firstDocumentMs, batches, commandMs, poolWaitMs,
        durationMs: Math.round(performance.now() - started) };
    } finally {
      await cursor.close();
      await session.endSession();
    }
  });
}

run().catch(error => {
  console.error(JSON.stringify({ errorName: error.name, mongoCode: Number.isInteger(error.code) ? error.code : undefined }));
  process.exitCode = 1;
}).finally(() => client?.close());
