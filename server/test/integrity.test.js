const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { describe, test, before, after } = require('node:test');
const mongoose = require('mongoose');
const { MongoClient } = mongoose.mongo;

const executable = process.env.ERP_TEST_MONGOD;
delete process.env.MONGO_URI;
process.env.ENABLE_ALERT_CRON = 'false';
process.env.AUTH_TOKEN_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_INITIAL_PASSWORD = randomBytes(20).toString('hex');
process.env.PARTNER_ACCESS_PIN = randomBytes(8).toString('hex');

const app = require('../server');
const { connectDB } = require('../config/db');
const { initializeAdminAuth } = require('../services/authService');
const { buildShipmentDocument } = require('../services/chinaWorkbookImporter');
const { reconcile } = require('../scripts/reconcileInventory');

let directory, proc, server, base, adminToken, frontendStockRows;
const testDatabase = 'erp_integrity_' + randomBytes(8).toString('hex');

async function openApi() {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  base = `http://127.0.0.1:${server.address().port}/api`;
}

async function getPort() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => socket.once('listening', resolve).once('error', reject));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function startReplicaSet() {
  directory = await fs.mkdtemp(path.join(process.env.ERP_TEST_SCRATCH || os.tmpdir(), 'erp-mongo-'));
  const port = await getPort();
  const host = `127.0.0.1:${port}`;
  proc = spawn(path.resolve(executable), ['--replSet', 'erpTest', '--bind_ip', '127.0.0.1',
    '--port', String(port), '--dbpath', directory, '--logpath', path.join(directory, 'mongod.log')], {
    windowsHide: true, stdio: 'ignore'
  });
  let spawnError;
  proc.once('error', error => { spawnError = error; });
  const deadline = Date.now() + 20000;
  while (true) {
    if (spawnError) throw spawnError;
    if (proc.exitCode !== null) throw new Error('Disposable MongoDB failed to start.');
    const client = new MongoClient(`mongodb://${host}/admin?directConnection=true`, { serverSelectionTimeoutMS: 1000 });
    try {
      await client.connect();
      await client.db().command({ replSetInitiate: { _id: 'erpTest', members: [{ _id: 0, host }] } });
      break;
    } catch (error) {
      if (Date.now() > deadline || error.name !== 'MongoServerSelectionError') throw error;
      await delay(200);
    } finally {
      await client.close();
    }
  }
  process.env.MONGO_URI = `mongodb://${host}/${testDatabase}?replicaSet=erpTest`;
  assert.equal(await connectDB(), true);
  // The suite owns this newly created loopback database and builds its expected indexes.
  for (const model of Object.values(mongoose.models)) await model.createIndexes();
  await initializeAdminAuth();
}

async function api(method, route, body, { token = adminToken, key = randomUUID() } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      'Idempotency-Key': key
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function expectApi(status, method, route, body, options) {
  const result = await api(method, route, body, options);
  assert.equal(result.status, status, method + ' ' + route + ': ' + JSON.stringify(result.body));
  return result.body;
}

const createMachine = (id, initialStock) =>
  expectApi(201, 'POST', '/global/machines', { id, model: id, brand: 'Test', initialStock });

const sale = (machineId, qty) => ({ machineId, qty, date: '2026-12-13', unitPrice: 1000 });
const createSale = (machineId, qty, options) => expectApi(201, 'POST', '/global/sales', sale(machineId, qty), options);

async function globalStock(id) {
  const machines = await expectApi(200, 'GET', '/global/machines');
  const sales = await expectApi(200, 'GET', '/global/sales');
  return frontendStockRows(machines, sales).find(machine => machine.id === id);
}

async function createShipment(id, items) {
  return expectApi(201, 'POST', '/global/china-shipments', {
    id, shipmentNo: id, invoiceNo: 'TEST-' + id, items: items.map(([itemId, sku, qty]) =>
      ({ id: itemId, sku, model: sku, qtyOrdered: qty, qtyShipped: qty }))
  });
}

const receiptPath = id => `/global/china-shipments/${id}/goods-receipt`;
const receipt = (id, qtyReceived) => ({ items: [{ id, qtyReceived }] });

before(async () => {
  ({ globalStockRows: frontendStockRows } = await import('../../client/src/utils/inventory.js'));
  await openApi();
  if (executable) {
    await startReplicaSet();
    const { token } = await expectApi(200, 'POST', '/auth/login', {
      role: 'ADMIN', path: 'local', password: process.env.ADMIN_INITIAL_PASSWORD
    });
    adminToken = token;
  }
});

after(async () => {
  await mongoose.disconnect();
  if (server) await new Promise(resolve => server.close(resolve));
  if (proc && proc.exitCode === null && proc.pid) {
    const exited = new Promise(resolve => proc.once('exit', resolve));
    proc.kill();
    await exited;
  }
  // Keep isolated fixture logs on demand. Remove only this process's verified temporary directory.
  if (directory && !process.env.ERP_TEST_KEEP_DATA) {
    const location = path.resolve(process.env.ERP_TEST_SCRATCH || os.tmpdir());
    assert.equal(path.dirname(directory).toLowerCase(), location.toLowerCase());
    assert.match(path.basename(directory), /^erp-mongo-/);
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('stock calculation preserves a gross quantity of 46 through a three-unit sale', () => {
  const [row] = frontendStockRows([{ id: 'fixture', initialStock: 46 }],
    [{ machineId: 'fixture', qty: 3 }, { machineId: 'fixture', qty: 5, cancelled: true }]);
  assert.equal(row.grossStock, 46);
  assert.equal(row.availableStock, 43);
  assert.equal(frontendStockRows([{ id: 'zero', stock: 100, initialStock: 0 }], [])[0].availableStock, 0);
});

test('reimporting the same checksum preserves identity, receipts, manual edits and financial records', () => {
  const existing = {
    id: 'fixture-shipment', notes: 'verified manual edit', settlementMode: 'shipment_ratio',
    importMetadata: { workbookChecksum: 'fixture-checksum' },
    items: [{ id: 'unchanged', qtyOrdered: 46, qtyReceived: 10 }],
    goodsReceipts: [{ id: 'completed-receipt', itemsReceived: [{ qty: 10 }] }],
    partnerReceipts: [{ id: 'confirmed-funding', amountLkr: 2000 }]
  };
  const first = buildShipmentDocument({ workbookChecksum: 'fixture-checksum', items: [] }, existing);
  assert.deepEqual(first.items, existing.items);
  assert.deepEqual(first.goodsReceipts, existing.goodsReceipts);
  assert.deepEqual(first.partnerReceipts, existing.partnerReceipts);
  assert.equal(first.notes, existing.notes);
  assert.deepEqual(buildShipmentDocument({ workbookChecksum: 'fixture-checksum' }, first), first);
  assert.throws(() => buildShipmentDocument({ workbookChecksum: 'different' }, existing), /conflicts/);
});

test('China ownership allocations and intermediary balances use consistent historical evidence', () => {
  const { calculateShipmentFinancialSummary } = require('../services/chinaImportService');
  const summary = calculateShipmentFinancialSummary({
    settlementMode: 'item_ownership', budgetUsdRate: 300,
    items: [
      { id: 'SHARED', qtyOrdered: 2, unitFobUsd: 10, ownershipCategory: 'SHARED' },
      { id: 'EXCLUSIVE', qtyOrdered: 1, unitFobUsd: 10, ownershipCategory: 'GLOBAL_EXCLUSIVE' }
    ],
    intermediaries: [{ id: 'ONE', name: 'Fixture' }, { id: 'TWO', name: 'Fixture Overseas' }],
    intermediaryAdvances: [{ id: 'A1', amountLkr: 300, intermediaryId: 'TWO', intermediaryName: 'Fixture' }],
    supplierPayments: [
      { id: 'P1', intermediaryName: 'Fixture Overseas', settledLkr: 100, status: 'Confirmed' },
      { id: 'P2', intermediaryId: 'TWO', settledLkr: 100, status: 'Draft' }
    ],
    customsExpenses: [{ status: 'Paid', actualLkr: 0, estimatedLkr: 98 }]
  });
  assert.equal(summary.anujayaPayableShareLkr, 3000);
  assert.equal(summary.globalPayableShareLkr, 6000);
  assert.equal(summary.totalSettledToChinaLkr, 100);
  assert.equal(summary.totalCustomsActual, 0);
  assert.equal(summary.intermediariesSummary[0].netBalanceLkr, 0);
  assert.equal(summary.intermediariesSummary[1].netBalanceLkr, 200);
  assert.deepEqual(summary.intermediariesSummary[1].paymentIds, ['P1', 'P2']);
});

test('reconciliation reports oversold stocks and snapshot-only evidence without altering either input', () => {
  const input = {
    machines: [{ id: 'M-X', initialStock: 0 }], sales: [{ id: 'S-X', machineId: 'M-X', qty: 1 }],
    shipments: [], yard: [], customers: [], payments: [],
    snapshot: { globalMachines: [{ id: 'M-X', initialStock: 10 }], globalSales: [{ id: 'S-JSON' }] }
  };
  const baseline = structuredClone(input);
  const report = reconcile(input);
  assert.deepEqual(input, baseline);
  assert.equal(report.global[0].expectedAvailable, -1);
  assert.ok(report.verified.some(entry => entry.issue === 'invalid-or-oversold-global-stock'));
  assert.ok(report.suspected.some(entry => entry.issue === 'snapshot-only-record'));
});

test('an unavailable database exposes health, fails readiness and rejects business reads and writes', async () => {
  const reconnect = Boolean(executable);
  if (reconnect) await mongoose.disconnect();
  try {
    await expectApi(200, 'GET', '/system/health');
    await expectApi(503, 'GET', '/system/readiness');
    await expectApi(503, 'GET', '/global/machines');
    await expectApi(503, 'POST', '/global/machines', { id: 'OUTAGE', initialStock: 40 });
    await expectApi(503, 'GET', '/auth/session');
  } finally {
    if (reconnect) assert.equal(await connectDB(), true);
  }
});

describe('disposable MongoDB replica set', { skip: !executable }, () => {
  test('read-only endpoints, reconnect and a fresh HTTP listener preserve records and never seed inventory', async () => {
    assert.deepEqual(await expectApi(200, 'GET', '/global/machines'), []);
    assert.deepEqual(await expectApi(200, 'GET', '/global/clients'), []);
    const machine = await createMachine('M-STABLE', 46);
    const baseline = await mongoose.connection.db.collections();
    const snapshots = () => Promise.all(baseline.map(collection => collection.find().sort({ _id: 1 }).toArray()));
    const before = await snapshots();
    const reads = ['/global/machines', '/global/sales', '/global/config', '/local/config', '/local/machines',
      '/global/disbursements', '/global/china-shipments', '/global/machine-ownership-rules', '/alerts/overview', '/alerts/logs', '/system/export-audit'];
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const endpoint of reads) await expectApi(200, 'GET', endpoint);
    }
    assert.deepEqual(await snapshots(), before);
    await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    assert.equal(await connectDB(), true);
    await openApi();
    assert.deepEqual((await expectApi(200, 'GET', '/global/machines'))[0], machine);
    await expectApi(403, 'POST', '/global/reset-baseline', {});
  });

  test('sale create, edit, cancellation, restore, payment, SKU change, deletion and replay affect stock once', async () => {
    await createMachine('M-SALE', 46);
    await createMachine('M-MOVE', 20);
    const salePath = '/global/sales';
    const options = { key: randomUUID() };
    let row = await createSale('M-SALE', 3, options);
    assert.equal((await createSale('M-SALE', 3, options)).id, row.id);
    await expectApi(409, 'POST', salePath, sale('M-SALE', 2), options);
    assert.equal((await globalStock('M-SALE')).grossStock, 46);
    assert.equal((await globalStock('M-SALE')).availableStock, 43);
    const target = salePath + '/' + row.id;
    row = await expectApi(200, 'PUT', target, { qty: 5 });
    assert.equal((await globalStock('M-SALE')).availableStock, 41);
    await expectApi(200, 'PUT', target, { cancelled: true });
    await expectApi(200, 'PUT', target, { cancelled: true });
    assert.equal((await globalStock('M-SALE')).availableStock, 46);
    await expectApi(200, 'PUT', target, { cancelled: false });
    await expectApi(200, 'PUT', target, { paymentStatus: 'PAID', paidAmount: 5000 });
    assert.equal((await globalStock('M-SALE')).availableStock, 41);
    await expectApi(200, 'PUT', target, { machineId: 'M-MOVE' });
    assert.equal((await globalStock('M-SALE')).availableStock, 46);
    assert.equal((await globalStock('M-MOVE')).availableStock, 15);
    await expectApi(200, 'PUT', target, { cancelled: true });
    await expectApi(200, 'DELETE', target);
    assert.equal((await globalStock('M-MOVE')).availableStock, 20);
    assert.equal(await mongoose.connection.collection('integrityrecords').countDocuments({
      kind: 'global.sale-created', 'movement.saleId': row.id, actor: 'admin'
    }), 1);
  });

  test('concurrent sales cannot oversell and invalid or externally manipulated quantities fail', async () => {
    await createMachine('M-RACE', 10);
    const results = await Promise.all([api('POST', '/global/sales', sale('M-RACE', 8)),
      api('POST', '/global/sales', sale('M-RACE', 8))]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    assert.equal((await globalStock('M-RACE')).availableStock, 2);
    for (const qty of [0, -1, 1.5, '2x', 'Infinity', null, undefined]) {
      await expectApi(400, 'POST', '/global/sales', sale('M-RACE', qty));
    }
    await expectApi(404, 'POST', '/global/sales', sale('M-UNKNOWN', 1));
    await expectApi(409, 'PUT', '/global/machines/M-RACE', { initialStock: 0 });
    await expectApi(400, 'PUT', '/global/machines/M-RACE', { $set: { initialStock: 99 } });
  });

  test('receipts commit partial and complete intake, replay safely, and leave shipped and ordered units intact', async () => {
    await createMachine('M-RECEIPT', 0);
    await createShipment('SHIP-RECEIPT', [['ITEM-1', 'M-RECEIPT', 46]]);
    const route = receiptPath('SHIP-RECEIPT');
    const key = randomUUID();
    let doc = await expectApi(200, 'POST', route, receipt('ITEM-1', 10), { key });
    assert.equal(doc.items[0].qtyOrdered, 46);
    assert.equal(doc.items[0].qtyShipped, 46);
    assert.equal(doc.items[0].qtyReceived, 10);
    assert.equal(doc.items[0].stockIntakeStatus, 'partially_received');
    assert.equal(doc.goodsReceipts[0].itemsReceived[0].qty, 10);
    assert.equal(doc.goodsReceipts[0].receivedBy, 'admin');
    doc = await expectApi(200, 'POST', route, receipt('ITEM-1', 10), { key });
    assert.equal(doc.items[0].qtyReceived, 10);
    assert.equal(doc.goodsReceipts.length, 1);
    await expectApi(409, 'POST', route, receipt('ITEM-1', 37));
    await expectApi(400, 'POST', route, receipt('UNKNOWN', 1));
    await expectApi(400, 'POST', route, { items: [receipt('ITEM-1', 1).items[0], receipt('ITEM-1', 1).items[0]] });
    doc = await expectApi(200, 'POST', route, receipt('ITEM-1', 36));
    assert.equal(doc.items[0].qtyReceived, 46);
    assert.equal(doc.status, 'received');
    assert.equal((await globalStock('M-RECEIPT')).grossStock, 46);
    await expectApi(409, 'POST', route, receipt('ITEM-1', 1));
    await expectApi(400, 'PUT', '/global/china-shipments/SHIP-RECEIPT', { items: [] });
  });

  test('multi-item receipt failure rolls back prior warehouse changes and concurrent receipts serialize', async () => {
    await createMachine('M-ATOMIC', 0);
    await createShipment('SHIP-ATOMIC', [['LINE-A', 'M-ATOMIC', 10], ['LINE-B', 'NOT-MAPPED', 10]]);
    const route = receiptPath('SHIP-ATOMIC');
    await expectApi(409, 'POST', route, { items: [{ id: 'LINE-A', qtyReceived: 3 }, { id: 'LINE-B', qtyReceived: 3 }] });
    assert.equal((await globalStock('M-ATOMIC')).grossStock, 0);
    let doc = await expectApi(200, 'GET', '/global/china-shipments/SHIP-ATOMIC');
    assert.equal(doc.items[0].qtyReceived, 0);
    assert.equal(doc.goodsReceipts.length, 0);
    const results = await Promise.all([api('POST', route, receipt('LINE-A', 7)), api('POST', route, receipt('LINE-A', 7))]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    doc = await expectApi(200, 'GET', '/global/china-shipments/SHIP-ATOMIC');
    assert.equal(doc.items[0].qtyReceived, 7);
    assert.equal((await globalStock('M-ATOMIC')).grossStock, 7);
  });

  test('warehouse mapping requires verification and refuses to repeat inconsistent legacy intake', async () => {
    await createMachine('M-VERIFY', 0);
    await createShipment('SHIP-VERIFY', [['LINE-V', 'UNVERIFIED', 4]]);
    const shipment = '/global/china-shipments/SHIP-VERIFY';
    await expectApi(409, 'POST', receiptPath('SHIP-VERIFY'), receipt('LINE-V', 1));
    const mapping = shipment + '/items/LINE-V/warehouse-sku';
    await expectApi(404, 'PUT', mapping, { globalMachineId: 'UNKNOWN', reason: 'Fixture SKU checked' });
    const doc = await expectApi(200, 'PUT', mapping, { globalMachineId: 'M-VERIFY', reason: 'Fixture SKU checked' });
    assert.equal(doc.items[0].mappingStatus, 'verified');
    assert.equal((await globalStock('M-VERIFY')).grossStock, 0);
    await expectApi(200, 'POST', receiptPath('SHIP-VERIFY'), receipt('LINE-V', 1));
    await expectApi(409, 'PUT', mapping, { globalMachineId: 'M-VERIFY', reason: 'Prior receipt exists' });

    // Recreate an old inconsistency found in the importer design, using a synthetic fixture.
    await mongoose.connection.collection('chinashipments').updateOne({ id: 'SHIP-VERIFY' },
      { $set: { 'items.0.qtyReceived': 0 } });
    await expectApi(409, 'POST', receiptPath('SHIP-VERIFY'), receipt('LINE-V', 1));
    assert.equal((await globalStock('M-VERIFY')).grossStock, 1);
  });

  test('financial ledgers preserve quantities, reject invalid amounts and prevent duplicate requests', async () => {
    const endpoint = '/global/china-shipments/SHIP-RECEIPT';
    const before = await expectApi(200, 'GET', endpoint);
    const payload = { receiptId: 'TEST-PR', date: '2026-12-13', partnerName: 'Fixture Partner', amountLkr: 500 };
    const key = randomUUID();
    await expectApi(200, 'POST', endpoint + '/partner-receipts', payload, { key });
    await expectApi(200, 'POST', endpoint + '/partner-receipts', payload, { key });
    await expectApi(409, 'POST', endpoint + '/partner-receipts', payload);
    await expectApi(400, 'POST', endpoint + '/customs-expenses', { actualLkr: null });
    await expectApi(200, 'POST', endpoint + '/customs-expenses', { actualLkr: 0, estimatedLkr: 0 });
    await expectApi(200, 'POST', endpoint + '/supplier-payments', {
      trxId: 'TRX-TEST', paymentDate: '2026-12-13', foreignAmount: 100, appliedFxRate: 10, settledLkr: 0
    });
    const after = await expectApi(200, 'GET', endpoint);
    assert.deepEqual(after.items, before.items);
    assert.deepEqual(after.goodsReceipts, before.goodsReceipts);
    assert.equal(after.partnerReceipts.length, 1);
    assert.equal(after.supplierPayments[0].settledLkr, 0);
    assert.equal(after.customsExpenses[0].actualLkr, 0);
    const record = after.customsExpenses[0];
    const edited = await expectApi(200, 'PUT', endpoint + '/customs-expenses/' + record.id, {
      actualLkr: 50, updatedAt: record.updatedAt
    });
    assert.equal(edited.customsExpenses[0].actualLkr, 50);
    await expectApi(409, 'PUT', endpoint + '/customs-expenses/' + record.id, {
      actualLkr: 75, updatedAt: record.updatedAt
    });
    const removed = await expectApi(200, 'DELETE', endpoint + '/customs-expenses/' + record.id);
    assert.equal(removed.customsExpenses.length, 0);
    assert.deepEqual(removed.items, before.items);
    assert.equal((await globalStock('M-RECEIPT')).grossStock, 46);
  });

  test('yard rentals use stable IDs, keep archived allocations, preserve zero, and serialize the last unit', async () => {
    const yard = '/local/machines';
    const cust = '/local/customers';
    await expectApi(201, 'POST', yard, { id: 'Y-10', machineCode: 'Y10', brand: 'Test', model: 'A-1', totalYardStock: 10 });
    await expectApi(201, 'POST', yard, { id: 'Y-1', machineCode: 'Y1', brand: 'Test', model: 'A-11', totalYardStock: 1 });
    await expectApi(201, 'POST', yard, { id: 'Y-0', machineCode: 'Y0', brand: 'Test', model: 'A-111', totalYardStock: 0 });
    const addCustomer = id => expectApi(201, 'POST', cust, { id, name: 'Fixture Customer' });
    const availability = async id => (await expectApi(200, 'GET', yard)).find(machine => machine.id === id).availableInYard;
    const rental = (machineId, yardMachineId) => ({
      machineId, yardMachineId, inventorySource: 'YARD', model: 'A-1', serialNumber: 'SER-' + machineId, status: 'Active'
    });
    let customer = await addCustomer('C-YARD');
    const active = rental('R-FIRST', 'Y-10');
    const path = cust + '/' + customer.id;
    customer = await expectApi(200, 'PUT', path, { __v: customer.__v ?? 0, rentals: [active] });
    assert.equal(await availability('Y-10'), 9);
    assert.equal(await availability('Y-1'), 1);
    assert.equal(await availability('Y-0'), 0);
    customer = await expectApi(200, 'PUT', path, { isArchived: true });
    assert.equal(await availability('Y-10'), 9);
    await expectApi(409, 'DELETE', path);
    const returned = { ...active, status: 'Returned' };
    const returnPayload = { __v: customer.__v, rentals: [returned] };
    const key = randomUUID();
    customer = await expectApi(200, 'PUT', path, returnPayload, { key });
    assert.equal(await availability('Y-10'), 10);
    await expectApi(200, 'PUT', path, returnPayload, { key });
    assert.equal(await availability('Y-10'), 10);
    await expectApi(409, 'PUT', path, returnPayload);
    customer = await expectApi(200, 'PUT', path, {
      __v: customer.__v, rentals: [{ ...active, returnDetails: null, returnDate: null }]
    });
    assert.equal(await availability('Y-10'), 9);
    const others = await Promise.all([addCustomer('C-SECOND'), addCustomer('C-THIRD')]);
    const results = await Promise.all(others.map(item => api('PUT', cust + '/' + item.id, {
      __v: item.__v ?? 0, rentals: [rental('R-' + item.id, 'Y-1')]
    })));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    assert.equal(await availability('Y-1'), 0);
    const concurrent = await Promise.all([
      api('PUT', path, { __v: customer.__v, rentals: [{ ...active, rentRate: 500 }] }),
      api('PUT', path, { __v: customer.__v, rentals: [returned] })
    ]);
    assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409]);
    const latest = (await expectApi(200, 'GET', cust)).find(item => item.id === customer.id);
    assert.equal(await availability('Y-10'), latest.rentals[0].status === 'Returned' ? 10 : 9);
  });

  test('Admin-only settings, payment replay and explicit expense dates remain functional', async () => {
    const { token } = await expectApi(200, 'POST', '/auth/login', {
      role: 'PARTNER', path: 'global', pin: process.env.PARTNER_ACCESS_PIN
    });
    await expectApi(403, 'GET', '/admin/company-settings', undefined, { token });
    await expectApi(403, 'POST', '/auth/change-password', {}, { token });
    await expectApi(400, 'PUT', '/admin/company-settings', { globalConfig: { usdRate: 'broken' } });
    await expectApi(200, 'PUT', '/admin/company-settings', { globalConfig: { usdRate: 315 }, company: { name: 'Fixture ERP' } });
    const config = await expectApi(200, 'GET', '/admin/company-settings');
    assert.equal(config.data.globalConfig.usdRate, 315);
    assert.equal(config.data.company.name, 'Fixture ERP');
    const pay = { date: '2026-12-13', month: 'December 2026', customerId: 'C-YARD', amount: 200 };
    const key = randomUUID();
    const first = await expectApi(201, 'POST', '/local/payments', pay, { key });
    const repeat = await expectApi(201, 'POST', '/local/payments', pay, { key });
    assert.equal(first.id, repeat.id);
    const expense = await expectApi(201, 'POST', '/local/expenses', {
      title: 'Fixture Expense', date: '2026-11-13', amount: 500, type: 'Operations'
    });
    assert.equal(expense.date, '2026-11-13');
    assert.equal((await expectApi(200, 'GET', '/local/expenses'))[0].date, expense.date);
  });
  test('operator index preflight and reconciliation CLI read the disposable database without changing it', async () => {
    const run = script => promisify(execFile)(process.execPath, script, { windowsHide: true });
    const scripts = path.join(__dirname, '..', 'scripts');
    const indexes = await run([path.join(scripts, 'checkIntegrityIndexes.js')]);
    const indexReport = JSON.parse(indexes.stdout.slice(indexes.stdout.indexOf('{'), indexes.stdout.lastIndexOf('}') + 1));
    assert.equal(indexReport.writableReplicaSetOrMongos, true);
    assert.ok(indexReport.checks.every(check => check.uniqueIndexPresent && check.duplicateGroups === 0));

    const before = await globalStock('M-STABLE');
    const output = path.join(directory, 'reconciliation.json');
    await run([path.join(scripts, 'reconcileInventory.js'), '--output', output]);
    const report = JSON.parse(await fs.readFile(output, 'utf8'));
    assert.equal(report.global.find(machine => machine.id === 'M-STABLE').expectedAvailable, 46);
    assert.deepEqual(await globalStock('M-STABLE'), before);
  });

  test('Chromium keeps quantities stable across navigation, reload, outage and recovery',
    { skip: !process.env.ERP_TEST_CHROMIUM }, async () => {
      const { startBrowser } = require('../test-support/chromiumSmoke');
      const { user, token } = await expectApi(200, 'POST', '/auth/login', {
        role: 'ADMIN', path: 'global', password: process.env.ADMIN_INITIAL_PASSWORD
      });
      const profile = path.join(directory, 'chromium-profile');
      const browser = await startBrowser(process.env.ERP_TEST_CHROMIUM, profile);
      const value = sku => `[...document.querySelectorAll('tbody tr')].find(row =>
        row.cells[0]?.innerText.trim() === ${JSON.stringify(sku)})?.cells[5]?.innerText.trim()`;
      try {
        await browser.command('Page.addScriptToEvaluateOnNewDocument', { source:
          `sessionStorage.setItem('consortium_erp_user', ${JSON.stringify(JSON.stringify(user))});
           sessionStorage.setItem('consortium_erp_token', ${JSON.stringify(token)});
           sessionStorage.setItem('consortium_erp_path', 'global');` });
        const readOnlySource = `document.querySelector('main')?.innerText.includes('Cached data may be stale')`;
        await browser.command('Page.navigate', { url: base.replace(/\/api$/, '') });
        await browser.click('Fleet Warehouse');
        await browser.waitFor(`${value('M-STABLE')} === '46'`);
        await browser.click('China Import & Finance');
        await browser.click('Stock Intake');
        await browser.waitFor("document.body.innerText.includes('Physical Goods Receipt & Warehouse Stock Intake')");
        await browser.click('Fleet Warehouse');
        await browser.waitFor(`${value('M-STABLE')} === '46'`);
        await browser.command('Page.reload');
        await browser.waitFor("document.querySelector('main')?.innerText.includes('Consortium Executive')");
        await browser.click('Fleet Warehouse');
        await browser.waitFor(`${value('M-STABLE')} === '46'`);
        await mongoose.disconnect();
        try {
          await browser.evaluate("window.dispatchEvent(new Event('online'))");
          await browser.waitFor(readOnlySource);
          assert.equal(await browser.evaluate(value('M-STABLE')), '46');
        } finally {
          assert.equal(await connectDB(), true);
        }
        await browser.evaluate("window.dispatchEvent(new Event('online'))");
        await browser.waitFor(`!(${readOnlySource})`);
        assert.equal(await browser.evaluate(value('M-STABLE')), '46');
        await createMachine('M-BROWSER-RACE', 46);
        await browser.evaluate("window.dispatchEvent(new Event('online'))");
        await browser.waitFor(`${value('M-BROWSER-RACE')} === '46'`);
        await browser.evaluate(`(() => {
          const original = window.fetch.bind(window);
          let hold = true;
          window.fetch = async (url, options) => {
            const response = await original(url, options);
            if (hold && String(url).endsWith('/global/inventory')) {
              hold = false;
              await new Promise(resolve => { window.releaseOlderInventory = resolve; });
            }
            return response;
          };
          window.dispatchEvent(new Event('online'));
        })()`);
        await browser.waitFor("typeof window.releaseOlderInventory === 'function'");
        await createSale('M-BROWSER-RACE', 3);
        await browser.evaluate("window.dispatchEvent(new Event('online'))");
        await browser.waitFor(`${value('M-BROWSER-RACE')} === '43'`);
        await browser.evaluate("window.releaseOlderInventory()");
        await delay(300);
        assert.equal(await browser.evaluate(value('M-BROWSER-RACE')), '43');
        assert.equal((await globalStock('M-STABLE')).grossStock, 46);
      } finally {
        await browser.stop();
      }
    });

});
