const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const { transaction } = require('../services/integrity');
const ChinaShipment = require('../models/ChinaShipment');
const GlobalMachine = require('../models/GlobalMachine');
const {
  AUTHORITATIVE_SHIPMENT_ID, DEFAULT_SHIPMENT_NO, parseAndValidateChinaWorkbook, buildShipmentDocument
} = require('../services/chinaWorkbookImporter');

async function main() {
  const { values: args } = parseArgs({
    options: {
      file: { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      'confirm-approval': { type: 'boolean' },
      'backup-archive': { type: 'string' },
      'backup-sha256': { type: 'string' },
      'shipment-no': { type: 'string', default: DEFAULT_SHIPMENT_NO },
      'imported-by': { type: 'string', default: 'CLI Importer' },
      'compare-database': { type: 'boolean' }
    }
  });
  if (!args.file || (args.apply && args['dry-run'])) {
    throw new Error('Provide --file and choose either the default dry-run or --apply.');
  }
  if (args.apply) {
    if (!args['confirm-approval'] || !args['backup-archive'] || !/^[a-f0-9]{64}$/i.test(args['backup-sha256'] || '')) {
      throw new Error('Apply requires explicit approval, the verified pre-import backup archive and its SHA-256 checksum.');
    }
    const stat = fs.statSync(args['backup-archive']);
    if (!stat.isFile() || !stat.size) throw new Error('The pre-import backup archive is missing or empty.');
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(args['backup-archive'])) hash.update(chunk);
    if (hash.digest('hex') !== args['backup-sha256'].toLowerCase()) throw new Error('The backup checksum does not match.');
  }

  const compare = args.apply || args['compare-database'];
  if (compare && !await connectDB()) throw new Error('Authoritative MongoDB connection unavailable.');
  try {
    const file = path.resolve(args.file);
    const machines = compare ? await GlobalMachine.find().lean() : [];
    const parsed = parseAndValidateChinaWorkbook(file, machines);
    const match = { $or: [
      { id: AUTHORITATIVE_SHIPMENT_ID },
      { shipmentNo: args['shipment-no'] },
      { 'importMetadata.workbookChecksum': parsed.workbookChecksum }
    ] };
    const inspect = async session => {
      const matches = compare ? await ChinaShipment.find(match).limit(2).session(session || null).lean() : [];
      if (matches.length > 1) throw new Error('Conflicting shipment identifiers. Review both records before import.');
      return matches[0] || null;
    };
    const existing = await inspect();
    const options = { shipmentNo: args['shipment-no'], importedBy: args['imported-by'] };
    const doc = buildShipmentDocument(parsed, existing, options);
    console.log(JSON.stringify({
      mode: args.apply ? 'apply' : 'dry-run',
      checksum: parsed.workbookChecksum,
      shipmentId: doc.id,
      proposedAction: existing ? 'unchanged' : compare ? 'create historical shipment' : 'verify workbook only',
      items: doc.items.length,
      units: parsed.reconciliation.totalUnits,
      reviewFlags: doc.historicalReviewFlags?.length ?? 0
    }, null, 2));
    if (!args.apply || existing) return;

    const shipmentObjectId = new mongoose.Types.ObjectId(createHash('sha256').update(doc.id).digest('hex').slice(0, 24));
    await transaction(async session => {
      const matchingShipment = await inspect(session);
      if (matchingShipment) {
        buildShipmentDocument(parsed, matchingShipment, options);
        return;
      }
      const { financialSummary, ...record } = doc;
      await ChinaShipment.create([{ ...record, _id: shipmentObjectId }], { session });
      await mongoose.connection.collection('integrityrecords').insertOne({
        _id: randomUUID(), kind: 'china.historical-import', actor: args['imported-by'],
        movement: { shipmentId: doc.id, checksum: parsed.workbookChecksum }, at: new Date()
      }, { session });
    });
  } finally {
    if (compare) await mongoose.disconnect();
  }
}

main().catch(error => {
  // Driver errors may contain connection information. Emit only approved messages.
  console.error(error.name === 'Error' ? error.message : 'Import failed. Check the workbook, connectivity and validation.');
  process.exitCode = 1;
});
