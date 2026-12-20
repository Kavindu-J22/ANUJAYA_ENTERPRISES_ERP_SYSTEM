// Read-only diagnostics for the configured database. Prints aggregate measurements only.
const { MongoClient, BSON } = require('mongoose').mongo;
const { performance } = require('node:perf_hooks');
const { customerProjection, customerFields, rentalFields } = require('../services/customerProjection');
const { yardAllocationCustomers } = require('../services/localInventory');

const uri = process.env.MONGO_URI?.trim();
const deadline = AbortSignal.timeout(150000);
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

function fieldStatistics(prefix, knownFields) {
  return [
    ...prefix,
    { $unwind: '$fields' },
    { $project: {
      field: '$fields.k', type: { $type: '$fields.v' },
      bytes: { $bsonSize: { v: '$fields.v' } },
      largeString: { $cond: [
        { $eq: [{ $type: '$fields.v' }, 'string'] },
        { $gte: [{ $strLenBytes: '$fields.v' }, 16384] }, false
      ] },
      base64DataUrl: { $cond: [
        { $eq: [{ $type: '$fields.v' }, 'string'] },
        { $regexMatch: { input: '$fields.v', regex: '^data:[^;]{0,128};base64,' } }, false
      ] }
    } },
    { $group: {
      _id: { field: '$field', type: '$type' }, count: { $sum: 1 },
      bytes: { $sum: '$bytes' }, maxBytes: { $max: '$bytes' },
      largeStrings: { $sum: { $cond: ['$largeString', 1, 0] } },
      base64DataUrls: { $sum: { $cond: ['$base64DataUrl', 1, 0] } }
    } },
    { $project: { _id: 0, field: '$_id.field', type: '$_id.type', count: 1, bytes: 1, maxBytes: 1,
      largeStrings: 1, base64DataUrls: 1, known: { $in: ['$_id.field', knownFields] } } },
    { $sort: { bytes: -1 } }
  ];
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
  await report('documentSizeDistribution', async () => ({
    ranges: await customers.aggregate([
      { $project: { bytes: { $bsonSize: '$$ROOT' } } },
      { $bucketAuto: { groupBy: '$bytes', buckets: 5, output: { count: { $sum: 1 } } } }
    ], options).toArray()
  }));
  await report('topLevelFields', async () => ({
    fields: await customers.aggregate(fieldStatistics([
      { $project: { fields: { $objectToArray: '$$ROOT' } } }
    ], [...customerFields, 'rentals']), options).toArray()
  }));
  await report('rentalFields', async () => ({
    fields: await customers.aggregate(fieldStatistics([
      { $unwind: '$rentals' },
      { $match: { rentals: { $type: 'object' } } },
      { $project: { fields: { $objectToArray: '$rentals' } } }
    ], [...new Set(rentalFields.map(field => field.split('.')[0]))]), options).toArray()
  }));
  await report('returnDetailFields', async () => ({
    fields: await customers.aggregate(fieldStatistics([
      { $unwind: '$rentals' },
      { $match: { 'rentals.returnDetails': { $type: 'object' } } },
      { $project: { fields: { $objectToArray: '$rentals.returnDetails' } } }
    ], [...rentalFields.filter(field => field.startsWith('returnDetails.')).map(field => field.split('.')[1]), 'receivedBy']), options).toArray()
  }));
  const explainRead = (name, projection) => report(name, async () => {
    const explain = await customers.find({}, { ...options, projection, sort: { createdAt: 1, _id: 1 } }).explain('executionStats');
    return {
      stages: planStages(explain.queryPlanner.winningPlan),
      documentsExamined: explain.executionStats.totalDocsExamined,
      keysExamined: explain.executionStats.totalKeysExamined,
      serverExecutionMs: explain.executionStats.executionTimeMillis
    };
  });
  await explainRead('executionPlan', undefined);
  await explainRead('projectedExecutionPlan', customerProjection);
  await report('compactAllocationRead', async () => {
    const started = performance.now();
    const rows = await customers.aggregate(yardAllocationCustomers().pipeline(), options).toArray();
    return { documents: rows.length, bsonBytes: rows.reduce((sum, row) => sum + BSON.calculateObjectSize(row), 0),
      durationMs: Math.round(performance.now() - started) };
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
  const measureRead = async (name, projection, batchSize) => report(name, async () => {
    batches = commandMs = poolWaitMs = 0;
    const session = client.startSession({ snapshot: true });
    const started = performance.now();
    const cursor = customers.find({}, {
      sort: { createdAt: 1, _id: 1 }, batchSize, session, projection,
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
  await measureRead('projectedCustomerRead', customerProjection, 1000);
  await measureRead('projectedSmallBatchRead', customerProjection, 8);
  await measureRead('completeCustomerRead', undefined, 1000);
  await measureRead('completeSmallBatchRead', undefined, 8);
}

run().catch(error => {
  console.error(JSON.stringify({ errorName: error.name, mongoCode: Number.isInteger(error.code) ? error.code : undefined }));
  process.exitCode = 1;
}).finally(() => client?.close());
