const mongoose = require('mongoose');
const { connectDB, getDbStatus } = require('../config/db');

// Load the same model definitions as the API without loading any environment file.
require('../data/store');
require('../models/AdminAuth');
require('../models/ChinaOperationalExpense');
require('../models/ChinaCustomerOrder');
require('../models/ChinaInvoiceRevision');
require('../models/spareParts');

async function main() {
  if (!await connectDB()) throw new Error('MongoDB unavailable.');
  try {
    const { connected } = await getDbStatus();
    const checks = [];
    for (const model of Object.values(mongoose.models)) {
      const unique = model.schema.indexes().filter(([, options]) => options.unique);
      if (unique.length === 0) continue;
      const collection = mongoose.connection.db.collection(model.collection.name);
      const indexes = await collection.indexes().catch(error => {
        if (error.code === 26) return [];
        throw error;
      });
      for (const [key, options] of unique) {
        const fields = Object.keys(key);
        // Existing constraints in this application are single-field unique indexes.
        const group = fields.length === 1 ? '$' + fields[0] : Object.fromEntries(fields.map(field => [field, '$' + field]));
        const duplicates = await collection.aggregate([
          ...(options.sparse ? [{ $match: { $or: fields.map(field => ({ [field]: { $exists: true } })) } }] : []),
          { $group: { _id: group, count: { $sum: 1 } } },
          { $match: { count: { $gt: 1 } } },
          { $count: 'groups' }
        ]).toArray();
        checks.push({
          collection: collection.collectionName, key,
          options: { unique: true, ...(options.sparse ? { sparse: true } : {}) },
          uniqueIndexPresent: indexes.some(index => index.unique && Boolean(index.sparse) === Boolean(options.sparse) && !index.partialFilterExpression &&
            JSON.stringify(index.key) === JSON.stringify(key)),
          duplicateGroups: duplicates[0]?.groups ?? 0
        });
      }
    }
    console.log(JSON.stringify({ writableReplicaSetOrMongos: connected, checks }, null, 2));
    if (!connected || checks.some(check => !check.uniqueIndexPresent || check.duplicateGroups)) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(() => {
  console.error('Unable to verify MongoDB topology and unique indexes.');
  process.exitCode = 1;
});
