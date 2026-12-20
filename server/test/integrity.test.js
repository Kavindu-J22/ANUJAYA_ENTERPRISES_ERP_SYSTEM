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
    '--port', String(port), '--dbpath', directory, '--logpath', path.join(directory, 'mongod.log'),
    '--setParameter', 'enableTestCommands=1'], {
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
  return { status: response.status, requestId: response.headers.get('X-Request-Id'), body: await response.json() };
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

test('indexed Local Machines allocation preserves legacy matching and serial counts', () => {
  const { allocations } = require('../services/localInventory');
  const machines = [
    { id: 'linked', machineCode: 'Dupe', brand: '', model: 'Solo' },
    { id: 'second', machineCode: ' DUPE ', brand: 'Smith', model: 'Common' },
    { id: 'legacy', machineCode: 'Leg  01', brand: 'North', model: 'Common' },
    { id: 'collision', machineCode: 'Another', brand: 'West', model: 'North Common' }
  ];
  const active = { status: 'Active', serialNumber: ' SERIAL-1 ' };
  const customers = [{ rentals: [
    { ...active, yardMachineId: 'linked', machineCode: 'Dupe' },
    { ...active, yardMachineId: 'missing', machineCode: 'Leg 01' },
    { ...active, yardMachineId: 'LINKED', model: 'Solo' },
    { ...active, machineCode: ' leg 01 ', model: 'Solo' },
    { ...active, machineCode: 'unknown', model: 'Solo' },
    { ...active, machineCode: 'dupe', model: 'Solo' },
    { ...active, model: 'Solo' },
    { ...active, model: 'Common' },
    { ...active, model: 'North Common' },
    { ...active, model: 'Smith Common' },
    { ...active, status: 'Returned', yardMachineId: 'linked' },
    { ...active, inventorySource: 'EXTERNAL', yardMachineId: 'linked' },
    { ...active, partnerId: 'partner', yardMachineId: 'linked' }
  ] }];
  const indexed = allocations(customers, machines, { indexMachines: true });
  assert.deepEqual(indexed, allocations(customers, machines));
  assert.deepEqual(Object.fromEntries(indexed.counts), { linked: 2, legacy: 1, second: 1 });
  assert.equal(indexed.serials.get('serial-1'), 12);

  const largeFleet = Array.from({ length: 1000 }, (_, id) => ({ id, machineCode: `fleet ${id}` }));
  const largeHistory = Array.from({ length: 8000 }, (_, i) => ({
    status: 'Active', machineCode: ` FLEET  ${i % largeFleet.length} `
  }));
  const largeCounts = allocations([{ rentals: largeHistory }], largeFleet, { indexMachines: true }).counts;
  assert.equal(largeCounts.size, largeFleet.length);
  assert.ok([...largeCounts.values()].every(count => count === 8));
});

test('authoritative refreshes share a flight, wait for sibling reads, and retry only temporary failures', async () => {
  const { createSnapshotRefresh, readSnapshot, withSnapshotRetry } =
    await import('../../client/src/services/snapshotRefresh.js');
  const refresh = createSnapshotRefresh();
  const calls = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const run = async () => { calls.push('initial'); await held; };
  const reconnect = async () => { calls.push('reconnect'); };
  const active = refresh(run, 1);
  assert.equal(refresh(run, 1), active);
  assert.equal(refresh(reconnect, 2, true), active);
  assert.equal(refresh(reconnect, 2, true), active);
  await Promise.resolve();
  assert.deepEqual(calls, ['initial']);
  release();
  await active;
  assert.deepEqual(calls, ['initial', 'reconnect']);

  let finishSibling;
  const sibling = new Promise(resolve => { finishSibling = resolve; });
  let attempts = 0;
  const failures = [];
  const verified = { success: true, data: ['fixture'] };
  const snapshot = withSnapshotRetry(() => {
    attempts++;
    return readSnapshot([
      ['/local/machines', async () => attempts === 1 ? { success: false, status: 503 } : verified],
      ['/local/customers', () => sibling]
    ], error => failures.push(error.message));
  }, () => true, () => {}, 0);
  await delay(5);
  assert.deepEqual(failures, ['/local/machines: HTTP 503']);
  assert.equal(attempts, 1);
  finishSibling(verified);
  assert.deepEqual(await snapshot, [verified, verified]);
  assert.equal(attempts, 2);

  let permanentAttempts = 0;
  await withSnapshotRetry(() => {
    permanentAttempts++;
    return readSnapshot([['/auth/session', async () => ({ success: false, status: 403 })]], () => {});
  }, () => true, () => {}, 0);
  assert.equal(permanentAttempts, 1);
});

describe('disposable MongoDB replica set', { skip: !executable }, () => {
  test('Local Machines reads legacy rentals and stock from one snapshot, including a large rental history', async t => {
    const Machine = mongoose.model('LocalMachine');
    const Customer = mongoose.model('LocalCustomer');
    const store = require('../data/store');
    const { allocations, loadYard, yardAllocationCustomers } = require('../services/localInventory');
    const { transaction } = require('../services/integrity');
    const id = 'Y-SNAPSHOT';
    const customerId = 'C-SNAPSHOT';
    const active = { status: 'Active', yardMachineId: id, serialNumber: 'yard batch' };
    const rentals = [
      ...Array.from({ length: 80 }, (_, index) => ({ ...active, machineId: 'R-' + index })),
      { status: 'Active', machineCode: '  SNAPSHOT   01 ' },
      { status: 'Active', model: 'test legacy model' },
      { ...active, status: 'Returned' },
      { ...active, inventorySource: 'EXTERNAL' },
      { ...active, isPartnerMachine: true, partnerId: 'FIXTURE-PARTNER' },
      { ...active, yardMachineId: 'REMOVED-YARD-ID', machineCode: 'snapshot 01' }
    ];
    const archivedHistories = Array.from({ length: 96 }, (_, index) => ({
      id: `C-SNAPSHOT-HISTORY-${index}`,
      rentals: Array.from({ length: 125 }, (_, rental) => ({
        ...active, machineId: `OLD-${rental}`, status: 'Returned',
        returnDetails: { remarks: 'history '.repeat(96), returnDate: '2026-09-15' }
      }))
    }));
    await Machine.collection.insertOne({
      id, machineCode: 'snapshot 01', brand: 'Test', model: 'Legacy Model', totalYardStock: 8100
    });
    await Customer.collection.insertOne({ id: customerId, code: customerId, name: 'Fixture', rentals });
    await Customer.collection.insertMany(archivedHistories);
    try {
      for (const [name, query] of [
        ['machines', Machine.find().sort({ id: 1 }).lean()],
        ['customers before', Customer.find().select('id rentals').lean()],
        ['customers after', yardAllocationCustomers()]
      ]) {
        const explain = await query.explain('executionStats');
        const plan = explain.stages?.find(stage => stage.$cursor)?.$cursor || explain;
        t.diagnostic(`${name}: ${JSON.stringify({
          plan: plan.queryPlanner.winningPlan,
          docsExamined: plan.executionStats.totalDocsExamined,
          keysExamined: plan.executionStats.totalKeysExamined,
          executionMs: plan.executionStats.executionTimeMillis
        })}`);
      }
      const measure = async run => {
        const start = performance.now();
        const result = await run();
        return { result, ms: Math.round(performance.now() - start) };
      };
      const full = await measure(() => Customer.find().select('id rentals').lean());
      const projected = await measure(() => yardAllocationCustomers());
      const rentalCount = rows => rows.reduce((total, row) => total + row.rentals.length, 0);
      const bytes = rows => rows.reduce((total, row) => total + mongoose.mongo.BSON.calculateObjectSize(row), 0);
      const summarize = sample => ({ ms: sample.ms, rentals: rentalCount(sample.result), bytes: bytes(sample.result) });
      assert.equal(rentalCount(full.result), 12086);
      assert.equal(rentalCount(projected.result), 85);
      assert.ok(bytes(projected.result) < bytes(full.result) / 100);
      const machines = await Machine.find().lean();
      assert.deepEqual(allocations(projected.result, machines, { indexMachines: true }), allocations(full.result, machines));
      const beforeSnapshot = trace => transaction(async session => {
        const { machines, customers } = await loadYard(session, trace);
        const { counts } = allocations(customers, machines, { indexMachines: true });
        return machines.map(machine => {
          const onRentCount = counts.get(machine.id) || 0;
          return { ...machine, onRentCount, availableInYard: Math.max(0, (machine.totalYardStock ?? 0) - onRentCount) };
        });
      });
      const before = await measure(beforeSnapshot);
      const after = await measure(() => store.getLocalMachines());
      assert.deepEqual(after.result, before.result);
      t.diagnostic(`Performance: ${JSON.stringify({
        customers: { before: summarize(full), after: summarize(projected) },
        snapshot: { beforeMs: before.ms, afterMs: after.ms }
      })}`);

      const { token } = await expectApi(200, 'POST', '/auth/login', {
        role: 'ADMIN', path: 'local', password: process.env.ADMIN_INITIAL_PASSWORD
      });
      const baselineGetter = t.mock.method(store, 'getLocalMachines', beforeSnapshot);
      let baseline;
      try {
        baseline = await measure(() => expectApi(200, 'GET', '/local/machines', undefined, { token }));
      } finally {
        baselineGetter.mock.restore();
      }
      const optimized = await measure(() => expectApi(200, 'GET', '/local/machines', undefined, { token }));
      assert.deepEqual(optimized.result, baseline.result);
      t.diagnostic(`Authenticated GET (ms): before ${baseline.ms}, after ${optimized.ms}`);
      for (let read = 0; read < 3; read++) {
        const machines = await expectApi(200, 'GET', '/local/machines', undefined, { token });
        const machine = machines.find(item => item.id === id);
        assert.equal(machine.machineCode, 'snapshot 01');
        assert.equal(machine.onRentCount, 82);
        assert.equal(machine.availableInYard, 8018);
        assert.equal(machine.totalYardStock, 8100);
      }
      await expectApi(200, 'POST', '/auth/logout', undefined, { token });
      assert.equal((await Machine.collection.findOne({ id })).totalYardStock, 8100);
      assert.deepEqual((await Customer.collection.findOne({ id: customerId })).rentals, rentals);
    } finally {
      await Customer.collection.deleteOne({ id: customerId });
      await Customer.collection.deleteMany({ id: { $in: archivedHistories.map(row => row.id) } });
      await Machine.collection.deleteOne({ id });
    }
  });

  test('Local Machines keeps one snapshot through a concurrent stock and rental update', { timeout: 10000 }, async t => {
    const Machine = mongoose.model('LocalMachine');
    const Customer = mongoose.model('LocalCustomer');
    const { transaction } = require('../services/integrity');
    const id = 'Y-SNAPSHOT-CONCURRENT';
    const customerId = 'C-SNAPSHOT-CONCURRENT';
    await Machine.collection.insertOne({ id, machineCode: id, model: 'Fixture', totalYardStock: 5 });
    await Customer.collection.insertOne({
      id: customerId, rentals: [{ status: 'Active', yardMachineId: id }]
    });
    let queryReached;
    let release;
    const ready = new Promise(resolve => { queryReached = resolve; });
    const waitForWriter = new Promise(resolve => { release = resolve; });
    const aggregate = Customer.aggregate.bind(Customer);
    const hook = t.mock.method(Customer, 'aggregate', (...args) => {
      const query = aggregate(...args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        queryReached();
        await waitForWriter;
        return exec();
      };
      return query;
    });
    const read = expectApi(200, 'GET', '/local/machines');
    try {
      await Promise.race([ready, read.then(() => { throw new Error('Allocation query was never held.'); })]);
      await transaction(async session => {
        await Machine.collection.updateOne({ id }, { $set: { totalYardStock: 6 } }, { session });
        await Customer.collection.updateOne({ id: customerId }, { $set: { 'rentals.0.status': 'Returned' } }, { session });
      });
      release();
      const old = (await read).find(machine => machine.id === id);
      assert.deepEqual([old.totalYardStock, old.onRentCount, old.availableInYard], [5, 1, 4]);
      hook.mock.restore();
      const current = (await expectApi(200, 'GET', '/local/machines')).find(machine => machine.id === id);
      assert.deepEqual([current.totalYardStock, current.onRentCount, current.availableInYard], [6, 0, 6]);
      for (const rentals of [{ status: 'Active' }, [null]]) {
        await Customer.collection.updateOne({ id: customerId }, { $set: { rentals } });
        const invalid = await expectApi(500, 'GET', '/local/machines');
        assert.equal(invalid.success, false);
      }
    } finally {
      release();
      await read.catch(() => {});
      await Customer.collection.deleteOne({ id: customerId });
      await Machine.collection.deleteOne({ id });
    }
  });

  test('Local Rental ledger reuses one customer and payment read for its alerts', async t => {
    const store = require('../data/store');
    const customers = t.mock.method(store, 'getLocalCustomers');
    const payments = t.mock.method(store, 'getLocalPayments');
    const result = await expectApi(200, 'GET', '/local/rental-ledger');
    assert.equal(customers.mock.callCount(), 1);
    assert.equal(payments.mock.callCount(), 1);
    assert.deepEqual(result.customers, await expectApi(200, 'GET', '/local/customers'));
    assert.deepEqual(result.payments, await expectApi(200, 'GET', '/local/payments'));
    assert.deepEqual(result.alerts, await expectApi(200, 'GET', '/alerts/overview'));
    await expectApi(401, 'GET', '/local/rental-ledger', undefined, { token: '' });
    const { token } = await expectApi(200, 'POST', '/auth/login', {
      role: 'PARTNER', path: 'global', pin: process.env.PARTNER_ACCESS_PIN
    });
    await expectApi(403, 'GET', '/local/rental-ledger', undefined, { token });
  });

  test('rental arrears preserve proration, returns, signed payments and duplicate billing month rules', () => {
    const { computeCustomerAlertDetails } = require('../services/alertService');
    const customer = { id: 'alert-fixture', baseOpeningBalance: 500, rentals: [
      { status: 'Returned', startDate: '2026-01-16', returnDetails: { returnDate: '2026-02-13' },
        rentRate: 3100, isProratedFirstMonth: true },
      { status: 'Active', startDate: '2026-02-01', rentRate: 2000 }
    ] };
    const payments = [
      ['January 2026', 600], ['January 2026', -100], ['February 2026', 1500], ['March 2026', 450]
    ].map(([month, amount]) => ({ customerId: customer.id, month, amount }));
    const activeMonth = 'March 2026';
    const allMonths = ['January 2026', 'February 2026', activeMonth];
    const alert = computeCustomerAlertDetails(customer, { activeMonth, allMonths }, payments);
    assert.deepEqual([alert.activeRentCount, alert.arrears, alert.monthlyRent, alert.paidInMonth, alert.totalBalanceDue],
      [1, 5200, 2000, 450, 6750]);
    assert.equal(alert.dueDate, '2026-03-05');
    assert.equal(computeCustomerAlertDetails(customer, {
      activeMonth, allMonths: ['January 2026', 'February 2026', 'January 2026', activeMonth]
    }, payments).totalBalanceDue, 3150);
    assert.equal(computeCustomerAlertDetails({ ...customer, isArchived: true }, { activeMonth, allMonths }, payments), null);
    assert.equal(computeCustomerAlertDetails(customer, { activeMonth: '2026-03' }, payments).dueDate, '2026-08-05');
  });

  test('authenticated Local reads preserve full histories and send compact alerts for a large ledger', async t => {
    const Customer = mongoose.model('LocalCustomer');
    const Payment = mongoose.model('LocalPayment');
    const Config = mongoose.model('LocalConfig');
    const alertService = require('../services/alertService');
    const months = Array.from({ length: 24 }, (_, index) => new Date(2025, index, 1)
      .toLocaleDateString('en-US', { month: 'long', year: 'numeric' }));
    const activeMonth = months.at(-1);
    const customers = Array.from({ length: 300 }, (_, index) => {
      const id = 'ALERT-BENCH-' + index;
      return { id, code: id, name: 'Fixture', baseOpeningBalance: 800, isArchived: index % 11 === 0,
        billingCycleDay: index % 27 + 1, rentals: Array.from({ length: 18 }, (_, i) => ({
          machineId: id + '-' + i, model: 'Fixture', startDate: '2025-01-16', rentRate: 1200 + i,
          status: i % 3 === 0 ? 'Active' : 'Returned', isProratedFirstMonth: i % 2 === 0,
          ...(i % 3 !== 0 && { returnDetails: { returnDate: '2025-12-22', remarks: 'Historical fixture '.repeat(35) } })
        })) };
    });
    const ids = customers.map(customer => customer.id);
    const payments = customers.flatMap(({ id }) => months.flatMap((month, index) => [
      { id: id + '-A' + index, customerId: id, month, amount: 300, reference: 'Fixture reference' },
      { id: id + '-B' + index, customerId: id, month, amount: -50 }
    ]));
    const previousConfig = await Config.collection.findOne();
    let configId;
    try {
      if (previousConfig) {
        await Config.collection.updateOne({ _id: previousConfig._id }, { $set: { activeMonth, allMonths: months } });
      } else {
        ({ insertedId: configId } = await Config.collection.insertOne({ activeMonth, allMonths: months }));
      }
      await Customer.collection.insertMany(customers);
      await Payment.collection.insertMany(payments);
      const network = async () => (await mongoose.connection.db.admin().command({ serverStatus: 1 })).network;
      const samples = [];
      let baselineRows;
      for (const optimized of [false, true]) {
        const client = new MongoClient(process.env.MONGO_URI, {
          compressors: optimized ? ['zlib'] : ['none'], monitorCommands: true,
          serverSelectionTimeoutMS: 5000
        });
        let batches = 0;
        client.on('commandSucceeded', event => {
          if (['find', 'getMore'].includes(event.commandName)) batches++;
        });
        await client.connect();
        try {
          const collection = client.db().collection(Customer.collection.name);
          const before = await network();
          const started = performance.now();
          const cursor = collection.find({}, {
            sort: optimized ? { createdAt: 1, _id: 1 } : { createdAt: 1 },
            ...(optimized && { batchSize: 1000 })
          });
          const first = await cursor.next();
          const firstMs = Math.round(performance.now() - started);
          const rows = first ? [first, ...await cursor.toArray()] : [];
          const ms = Math.round(performance.now() - started);
          const after = await network();
          samples.push({ optimized, firstMs, ms, batches, rows: rows.length,
            physicalBytes: Number(after.physicalBytesOut) - Number(before.physicalBytesOut) });
          if (!optimized) {
            baselineRows = rows;
            const explain = await collection.find().sort({ createdAt: 1 }).explain('executionStats');
            t.diagnostic(`Original query plan: ${JSON.stringify({
              plan: explain.queryPlanner.winningPlan,
              documentsExamined: explain.executionStats.totalDocsExamined,
              executionMs: explain.executionStats.executionTimeMillis
            })}`);
          } else assert.deepEqual(rows, baselineRows);
        } finally {
          await client.close();
        }
      }
      t.diagnostic(`Customer wire benchmark: ${JSON.stringify(samples)}`);
      assert.ok(samples[1].physicalBytes < samples[0].physicalBytes / 2);
      assert.ok(samples[1].batches <= samples[0].batches);
      const measure = async load => {
        const started = performance.now();
        const result = await load();
        return { result, ms: Math.round(performance.now() - started), bytes: Buffer.byteLength(JSON.stringify(result)) };
      };
      const before = process.env.ERP_TEST_ALERT_BASELINE;
      if (before) {
        const Module = require('node:module');
        const filename = require.resolve('../services/alertService');
        const legacy = new Module(filename, module);
        legacy.filename = filename;
        legacy.paths = module.paths;
        legacy._compile((await fs.readFile(before, 'utf8')).replace(/^\uFEFF/, ''), filename);
        const oldRead = await measure(() => legacy.exports.getLocalRentalLedger());
        const newRead = await measure(() => alertService.getLocalRentalLedger());
        assert.deepEqual(newRead.result, oldRead.result);
        const oldCalc = await measure(() => legacy.exports.buildAlertsOverview(oldRead.result.customers, oldRead.result.payments, { activeMonth, allMonths: months }));
        const newCalc = await measure(() => alertService.buildAlertsOverview(oldRead.result.customers, oldRead.result.payments, { activeMonth, allMonths: months }));
        assert.deepEqual(newCalc.result, oldCalc.result);
        t.diagnostic(`Original/optimized complete ledger service: ${oldRead.ms}/${newRead.ms}ms. Alert calculation: ${oldCalc.ms}/${newCalc.ms}ms.`);
      }
      const ledger = await measure(() => expectApi(200, 'GET', '/local/rental-ledger?detail=summary'));
      const ledgerDetails = await measure(() => expectApi(200, 'GET', '/local/rental-ledger'));
      assert.ok(ledger.bytes < ledgerDetails.bytes * 0.6);
      assert.deepEqual(ledger.result.alerts.counts, ledgerDetails.result.alerts.counts);
      assert.ok(ledger.result.alerts.allTracked.every(row => !('activeRentals' in row) && Object.keys(row.customer).length === 1));
      const start = performance.now();
      await expectApi(200, 'GET', '/auth/session');
      const fleet = require('../data/store');
      const loadMachines = fleet.getLocalMachines.bind(fleet);
      t.mock.method(fleet, 'getLocalMachines', async (...args) => {
        try {
          return await loadMachines(...args);
        } catch (error) {
          t.diagnostic(`Isolated fleet command: ${error.codeName || error.name} ${error.message}`);
          throw error;
        }
      });
      const [readCustomers, readPayments, summary] = await Promise.all([
        measure(() => expectApi(200, 'GET', '/local/customers')),
        measure(() => expectApi(200, 'GET', '/local/payments')),
        measure(() => expectApi(200, 'GET', '/alerts/overview?summary=1')),
        ...['/local/machines', '/local/config', '/local/partners', '/local/expenses', '/alerts/logs']
          .map(route => expectApi(200, 'GET', route))
      ]);
      assert.equal(readCustomers.result.filter(customer => ids.includes(customer.id)).length, customers.length);
      assert.equal(readPayments.result.filter(payment => ids.includes(payment.customerId)).length, payments.length);
      const fixture = readCustomers.result.find(customer => customer.id === customers[1].id);
      assert.deepEqual(fixture.rentals, customers[1].rentals);
      const compressedResponse = await fetch(base + '/local/customers', {
        headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Encoding': 'gzip' }
      });
      assert.equal(compressedResponse.status, 200);
      assert.equal(compressedResponse.headers.get('Content-Encoding'), 'gzip');
      assert.ok(Number(compressedResponse.headers.get('Content-Length')) < readCustomers.bytes / 2);
      assert.deepEqual(await compressedResponse.json(), readCustomers.result);
      t.diagnostic(`Customer JSON bytes ${readCustomers.bytes}; gzip transfer bytes ${compressedResponse.headers.get('Content-Length')}`);
      const diagnostic = await promisify(execFile)(process.execPath,
        [path.join(__dirname, '../scripts/diagnoseCustomerReads.js')], { windowsHide: true });
      const reports = diagnostic.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const collectionReport = reports.find(row => row.name === 'collection');
      const readReport = reports.find(row => row.name === 'completeCustomerRead');
      assert.equal(collectionReport.documents, customers.length);
      assert.equal(collectionReport.rentalCount, customers.length * 18);
      assert.equal(readReport.documents, customers.length);
      assert.equal(readReport.rentalCount, customers.length * 18);
      assert.doesNotMatch(diagnostic.stdout, /ALERT-BENCH-|Historical fixture/);
      const { allTracked, ...ledgerSummary } = ledger.result.alerts;
      assert.deepEqual(summary.result, ledgerSummary);
      t.diagnostic(`Authenticated reads ms/JSON bytes: ${JSON.stringify({
        compactLedger: [ledger.ms, ledger.bytes], detailedLedger: [ledgerDetails.ms, ledgerDetails.bytes],
        customers: [readCustomers.ms, readCustomers.bytes], payments: [readPayments.ms, readPayments.bytes],
        alerts: [summary.ms, summary.bytes], completeLocalReadsMs: Math.round(performance.now() - start)
      })}`);
    } finally {
      await Payment.collection.deleteMany({ customerId: { $in: ids } });
      await Customer.collection.deleteMany({ id: { $in: ids } });
      if (previousConfig) await Config.collection.replaceOne({ _id: previousConfig._id }, previousConfig);
      else if (configId) await Config.collection.deleteOne({ _id: configId });
    }
  });

  test('full customer cursor retains legacy fields and one snapshot across multiple batches', async t => {
    const Customer = mongoose.model('LocalCustomer');
    const store = require('../data/store');
    const ids = Array.from({ length: 1002 }, (_, index) => 'CUSTOMER-CURSOR-' + String(index).padStart(4, '0'));
    const records = ids.map((id, index) => ({
      id, name: id, code: id, createdAt: new Date(2025, 0, 1),
      baseOpeningBalance: index, legacyMetadata: { preserve: true },
      rentals: [{ machineId: id, status: index % 2 ? 'Active' : 'Returned', legacyNotes: 'Preserve this history' }]
    }));
    await Customer.collection.insertMany(records);
    const before = await Customer.find({ id: { $in: ids } }).sort({ createdAt: 1, _id: 1 }).lean();
    const originalFind = Customer.collection.find.bind(Customer.collection);
    let entered;
    let release;
    const started = new Promise(resolve => { entered = resolve; });
    const writerFinished = new Promise(resolve => { release = resolve; });
    const hook = t.mock.method(Customer.collection, 'find', (...args) => {
      const cursor = originalFind(...args);
      const toArray = cursor.toArray.bind(cursor);
      cursor.toArray = async () => {
        entered();
        await writerFinished;
        return toArray();
      };
      return cursor;
    });
    const pending = store.getLocalCustomers();
    try {
      await Promise.race([started, pending.then(() => { throw new Error('Customer cursor was not held.'); })]);
      await Customer.collection.updateOne({ id: ids.at(-1) }, { $set: { baseOpeningBalance: -999 } });
      release();
      const snapshot = (await pending).filter(row => ids.includes(row.id));
      assert.deepEqual(snapshot, before);
      hook.mock.restore();
      const current = await expectApi(200, 'GET', '/local/customers');
      assert.equal(current.find(row => row.id === ids.at(-1)).baseOpeningBalance, -999);
      assert.equal(current.filter(row => ids.includes(row.id)).length, records.length);
    } finally {
      release();
      await pending.catch(() => {});
      await Customer.collection.deleteMany({ id: { $in: ids } });
    }
  });

  test('projected customer reads and compact write validation preserve large legacy histories', async t => {
    const Customer = mongoose.model('LocalCustomer');
    const Machine = mongoose.model('LocalMachine');
    const store = require('../data/store');
    const { transaction } = require('../services/integrity');
    const { loadYard, loadYardAllocations } = require('../services/localInventory');
    const id = 'CRUD-PROJECTION-YARD';
    const historical = 'CRUD-PROJECTION-HISTORICAL';
    const customerIds = Array.from({ length: 29 }, (_, index) => 'CRUD-PROJECTION-' + index);
    const customerRows = customerIds.map((customerId, index) => ({
      id: customerId, code: customerId, name: 'Synthetic customer',
      baseOpeningBalance: 123, legacyAttachment: 'data:application/pdf;base64,' + 'A'.repeat(90000),
      rentals: Array.from({ length: index < 2 ? 6 : 5 }, (_, n) => ({
        machineId: customerId + '-' + n, status: 'Returned', model: 'Fixture',
        rentRate: 500, startDate: '2025-01-01', returnDate: '2025-02-01',
        ...(index === 0 && n === 0 && { yardMachineId: historical }),
        legacyRentalField: 'B'.repeat(3000),
        returnDetails: { returnDate: '2025-02-01', receivedBy: 'Fixture inspector', legacyCode: 'preserve' }
      }))
    }));
    await Machine.collection.insertMany([
      { id, brand: 'Test', model: id, machineCode: id, totalYardStock: 1 },
      { id: historical, brand: 'Test', model: historical, machineCode: historical, totalYardStock: 1 }
    ]);
    await Customer.collection.insertMany(customerRows);
    const newId = 'CRUD-PROJECTION-NEW';
    const anotherId = 'CRUD-PROJECTION-ANOTHER';
    const measure = async (label, work) => {
      const start = performance.now();
      const result = await work();
      t.diagnostic(`${label}: ${Math.round(performance.now() - start)}ms`);
      return result;
    };
    try {
      const full = await measure('Full customer GET', () => expectApi(200, 'GET', '/local/customers?detail=full'));
      const projected = await measure('Projected customer GET', () => expectApi(200, 'GET', '/local/customers'));
      assert.equal(projected.length, full.length);
      const fixture = projected.find(row => row.id === customerIds[0]);
      assert.equal(fixture.rentals.length, 6);
      assert.equal(fixture.rentals[0].returnDetails.receivedBy, 'Fixture inspector');
      assert.equal(fixture.legacyAttachment, undefined);
      assert.equal(fixture.rentals[0].legacyRentalField, undefined);
      const bytes = rows => Buffer.byteLength(JSON.stringify(rows));
      assert.ok(bytes(projected) < bytes(full) / 20);
      t.diagnostic(`Customer response bytes: full ${bytes(full)}, projected ${bytes(projected)}`);
      const diagnostic = await promisify(execFile)(process.execPath,
        [path.join(__dirname, '../scripts/diagnoseCustomerReads.js')], { windowsHide: true });
      const reports = diagnostic.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const topLevel = reports.find(row => row.name === 'topLevelFields');
      const rentalFields = reports.find(row => row.name === 'rentalFields');
      assert.ok(topLevel.fields.some(field => field.field === 'legacyAttachment' && !field.known && field.largeStrings === 29));
      assert.ok(rentalFields.fields.some(field => field.field === 'legacyRentalField' && !field.known && field.count === 147));
      assert.doesNotMatch(diagnostic.stdout, /CRUD-PROJECTION-|data:application\/pdf;base64/);
      assert.equal((await expectApi(200, 'GET', '/local/customers/' + fixture.id)).legacyAttachment, customerRows[0].legacyAttachment);
      const oldYard = await measure('Old transaction full allocation read', () => transaction(session => loadYard(session)));
      const compact = await measure('Optimized transaction compact allocation read', () => transaction(session => loadYardAllocations(session)));
      assert.ok(bytes(compact.customers) < bytes(oldYard.customers) / 10);
      const count = await Customer.countDocuments();
      const key = randomUUID();
      const create = { id: newId, name: 'New fixture', rentals: [] };
      const created = await measure('Customer registration without rentals', () => expectApi(201, 'POST', '/local/customers', create, { key }));
      assert.equal(created.code, 'CUST-' + String(count + 1).padStart(3, '0'));
      assert.equal((await expectApi(201, 'POST', '/local/customers', create, { key })).id, created.id);
      const rental = { machineId: 'CRUD-ASSIGN', yardMachineId: id, inventorySource: 'YARD',
        model: id, serialNumber: 'CRUD-SERIAL', status: 'Active', rentRate: 500 };
      let current = await measure('Assignment to customer previously excluded from allocation projection',
        () => expectApi(200, 'PUT', '/local/customers/' + newId, { rentals: [rental], __v: created.__v ?? 0 }));
      await expectApi(409, 'POST', '/local/customers', { id: anotherId, name: 'Oversell', rentals: [{ ...rental, machineId: 'CRUD-SECOND' }] });
      await expectApi(409, 'DELETE', '/local/machines/' + historical);
      const putRental = async (label, changes) => {
        current = await measure(label, () => expectApi(200, 'PUT', '/local/customers/' + newId,
          { rentals: [{ ...current.rentals[0], ...changes }], __v: current.__v ?? 0 }));
      };
      await putRental('Rental edit', { rentRate: 600 });
      await putRental('Machine return', { status: 'Returned', returnDate: '2026-12-20',
        returnDetails: { slipNo: 'CRUD-RETURN', returnDate: '2026-12-20', remarks: 'Fixture', deductAmount: 600 } });
      assert.equal((await expectApi(200, 'GET', '/local/machines')).find(row => row.id === id).availableInYard, 1);
      await putRental('Return rollback', { status: 'Active', returnDate: null, returnDetails: null });
      assert.equal((await expectApi(200, 'GET', '/local/machines')).find(row => row.id === id).availableInYard, 0);
      await measure('Machine stock update', () => expectApi(200, 'PUT', '/local/machines/' + id, { totalYardStock: 2 }));
      const second = await measure('Customer registration with yard and external rentals', () =>
        expectApi(201, 'POST', '/local/customers', { id: anotherId, name: 'Second fixture', rentals: [
          { ...rental, machineId: 'CRUD-SECOND', serialNumber: 'CRUD-SECOND-SERIAL' },
          { machineId: 'CRUD-EXTERNAL', inventorySource: 'EXTERNAL', model: id, serialNumber: 'CRUD-EXTERNAL-SN', status: 'Active' },
          { machineId: 'CRUD-PARTNER-RENTAL', isPartnerMachine: true, partnerId: 'FIXTURE-PARTNER', model: id,
            serialNumber: 'CRUD-PARTNER-SN', status: 'Active' }
        ] }));
      const externalReturned = await expectApi(200, 'PUT', '/local/customers/' + second.id, {
        __v: second.__v, rentals: second.rentals.map(item => item.machineId === 'CRUD-SECOND' ? item :
          { ...item, status: 'Returned', returnDate: '2026-12-20' })
      });
      assert.equal((await expectApi(200, 'GET', '/local/machines')).find(row => row.id === id).availableInYard, 0);
      await expectApi(200, 'PUT', '/local/customers/' + second.id, {
        __v: externalReturned.__v, rentals: externalReturned.rentals.map(item => ({ ...item, status: 'Returned' }))
      });
      await expectApi(200, 'DELETE', '/local/customers/' + second.id);
      const legacyEdit = await measure('Projected customer rental edit', () =>
        expectApi(200, 'PUT', '/local/customers/' + fixture.id, {
          __v: fixture.__v ?? 0, rentals: fixture.rentals.map((rental, n) => n === 0 ? { ...rental, rentRate: 550 } : rental)
        }));
      const persisted = await Customer.collection.findOne({ id: fixture.id });
      assert.equal(persisted.legacyAttachment, customerRows[0].legacyAttachment);
      assert.equal(persisted.rentals[0].legacyRentalField, customerRows[0].rentals[0].legacyRentalField);
      assert.equal(persisted.rentals[0].returnDetails.legacyCode, 'preserve');
      assert.equal(legacyEdit.rentals[0].rentRate, 550);
      await measure('Customer archive', () => expectApi(200, 'PUT', '/local/customers/' + fixture.id, { isArchived: true, __v: legacyEdit.__v }));
      const updated = await Customer.collection.findOne({ id: fixture.id });
      await expectApi(200, 'PUT', '/local/customers/' + fixture.id, { isArchived: false, __v: updated.__v });
      const returned = await expectApi(200, 'PUT', '/local/customers/' + newId, {
        rentals: [{ ...current.rentals[0], status: 'Returned', returnDate: '2026-12-20' }], __v: current.__v
      });
      assert.equal(returned.rentals[0].status, 'Returned');
      await expectApi(200, 'DELETE', '/local/customers/' + newId);
      await expectApi(200, 'DELETE', '/local/machines/' + id);
    } finally {
      await Customer.collection.deleteMany({ id: { $in: [...customerIds, newId, anotherId] } });
      await Machine.collection.deleteMany({ id: { $in: [id, historical] } });
    }
  });

  test('closing a rental-ledger request cancels its outstanding reads', { timeout: 5000 }, async t => {
    const store = require('../data/store');
    let entered;
    let cancelled;
    const queryStarted = new Promise(resolve => { entered = resolve; });
    const queryCancelled = new Promise(resolve => { cancelled = resolve; });
    t.mock.method(store, 'getLocalCustomers', options => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        cancelled(options.signal.reason);
        reject(options.signal.reason);
      }, { once: true });
      entered(options);
    }));
    const controller = new AbortController();
    const response = fetch(base + '/local/rental-ledger', {
      headers: { Authorization: `Bearer ${adminToken}` }, signal: controller.signal
    });
    try {
      const options = await Promise.race([queryStarted, response.then(() => { throw new Error('Query was not held.'); })]);
      assert.equal(options.maxTimeMS, 40000);
      controller.abort();
      await assert.rejects(response, { name: 'AbortError' });
      assert.equal((await queryCancelled).name, 'AbortError');
    } finally {
      controller.abort();
      await response.catch(() => {});
    }
  });

  test('Local Machines identifies query and transaction errors, cleans up sessions, and recovers',
    { timeout: 45000 }, async t => {
    const admin = mongoose.connection.db.admin();
    const failCommand = data => admin.command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data });
    const slowCustomerQuery = {
      failCommands: ['aggregate'], namespace: `${testDatabase}.localcustomers`,
      blockConnection: true, blockTimeMS: 250
    };
    const startSession = mongoose.startSession.bind(mongoose);
    let closed = 0;
    t.mock.method(mongoose, 'startSession', async (...options) => {
      const session = await startSession(...options);
      const close = session.endSession.bind(session);
      session.endSession = async () => { closed++; return close(); };
      return session;
    });
    const capture = console.warn.bind(console);
    const failures = [];
    t.mock.method(console, 'warn', (message, ...rest) => {
      if (typeof message === 'string' && message.includes('"event":"api.request_failed"')) failures.push(JSON.parse(message));
      capture(message, ...rest);
    });
    try {
      await failCommand(slowCustomerQuery);
      const started = performance.now();
      await expectApi(200, 'GET', '/local/machines');
      assert.ok(performance.now() - started >= 200);

      await failCommand({ ...slowCustomerQuery, errorCode: 50 });
      const queryFailure = await api('GET', '/local/machines');
      assert.equal(queryFailure.status, 504);
      assert.equal(queryFailure.requestId, queryFailure.body.requestId);
      assert.equal(failures.at(-1).requestId, queryFailure.requestId);
      assert.equal(failures.at(-1).operation, 'LocalCustomer.aggregate');
      assert.equal(failures.at(-1).category, 'DATABASE_QUERY_TIMEOUT');
      assert.equal(failures.at(-1).mongoCode ?? failures.at(-1).causeCode, 50);
      assert.ok(failures.at(-1).timingsMs['LocalCustomer.aggregate'] >= 200);

      await failCommand({ ...slowCustomerQuery, blockTimeMS: 16000 });
      const snapshotFailure = await api('GET', '/local/machines');
      assert.equal(snapshotFailure.status, 504);
      assert.equal(failures.at(-1).operation, 'LocalCustomer.aggregate');
      assert.ok(failures.at(-1).durationMs >= 14000);
      await failCommand({ failCommands: ['commitTransaction'], blockConnection: true, blockTimeMS: 16000 });
      const { transaction } = require('../services/integrity');
      await assert.rejects(transaction(session => mongoose.model('LocalMachine').findOne().session(session).lean()),
        { name: 'MongoOperationTimeoutError' });
      await expectApi(200, 'GET', '/local/machines');
      assert.equal(closed, 5);
    } finally {
      await admin.command({ configureFailPoint: 'failCommand', mode: 'off' });
    }
  });

  test('read-only endpoints, reconnect and a fresh HTTP listener preserve records and never seed inventory', async () => {
    assert.deepEqual(await expectApi(200, 'GET', '/global/machines'), []);
    assert.deepEqual(await expectApi(200, 'GET', '/global/clients'), []);
    const machine = await createMachine('M-STABLE', 46);
    const baseline = await mongoose.connection.db.collections();
    const snapshots = () => Promise.all(baseline.map(collection => collection.find().sort({ _id: 1 }).toArray()));
    const before = await snapshots();
    const reads = ['/global/machines', '/global/sales', '/global/config', '/local/config', '/local/machines', '/local/rental-ledger',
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
  test('Local financial and partner CRUD and Global client management persist without stock changes', async () => {
    const stockBefore = await expectApi(200, 'GET', '/local/machines');
    await expectApi(201, 'POST', '/local/customers', { id: 'CRUD-FIXTURE', name: 'Fixture customer for payment' });
    const payKey = randomUUID();
    const paymentBody = { id: 'CRUD-PAYMENT', customerId: 'CRUD-FIXTURE', month: 'December 2026', date: '2026-12-20', amount: 1000 };
    const payment = await expectApi(201, 'POST', '/local/payments', paymentBody, { key: payKey });
    assert.equal((await expectApi(201, 'POST', '/local/payments', paymentBody, { key: payKey })).id, payment.id);
    await expectApi(200, 'PUT', '/local/payments/' + payment.id, { amount: 1500, __v: payment.__v });
    await expectApi(409, 'PUT', '/local/payments/' + payment.id, { amount: 1600, __v: payment.__v });
    assert.equal((await expectApi(200, 'GET', '/local/payments')).find(row => row.id === payment.id).amount, 1500);
    await expectApi(200, 'DELETE', '/local/payments/' + payment.id);
    assert.ok(!(await expectApi(200, 'GET', '/local/payments')).some(row => row.id === payment.id));
    await expectApi(200, 'DELETE', '/local/customers/CRUD-FIXTURE');
    const expense = await expectApi(201, 'POST', '/local/expenses', {
      id: 'CRUD-EXPENSE', title: 'Fixture operating expense', date: '2026-12-20', amount: 500, type: 'Operations'
    });
    await expectApi(200, 'PUT', '/local/expenses/' + expense.id, { amount: 650, __v: expense.__v });
    assert.equal((await expectApi(200, 'GET', '/local/expenses')).find(row => row.id === expense.id).amount, 650);
    await expectApi(200, 'DELETE', '/local/expenses/' + expense.id);
    const partner = await expectApi(201, 'POST', '/local/partners', { id: 'CRUD-PARTNER', name: 'Fixture partner' });
    const purchase = { id: 'PUR-FIXTURE', date: '2026-12-20', itemDescription: 'Fixture part', qty: 2, unitPrice: 100, total: 200 };
    const ledger = await expectApi(200, 'PUT', '/local/partners/' + partner.id, {
      __v: partner.__v, purchases: [purchase],
      returns: [{ id: 'RET-FIXTURE', date: '2026-12-20', itemDescription: 'Fixture part', qty: 1, unitPrice: 100, total: 100 }],
      payments: [{ id: 'PAY-FIXTURE', date: '2026-12-20', amount: 100 }]
    });
    await expectApi(409, 'PUT', '/local/partners/' + partner.id, { purchases: [] });
    const persisted = (await expectApi(200, 'GET', '/local/partners')).find(row => row.id === partner.id);
    assert.equal(persisted.purchases[0].total, 200);
    assert.equal(persisted.returns[0].total, 100);
    assert.equal(persisted.payments[0].amount, 100);
    await expectApi(200, 'PUT', '/local/partners/' + partner.id, { __v: ledger.__v, purchases: [], returns: [], payments: [] });
    await expectApi(200, 'DELETE', '/local/partners/' + partner.id);
    const client = await expectApi(201, 'POST', '/global/clients', {
      id: 'CRUD-GLOBAL-CLIENT', code: 'CRUD-GLOBAL-CLIENT', name: 'Fixture global client'
    });
    await expectApi(200, 'PUT', '/global/clients/' + client.id, { name: 'Updated fixture global client' });
    assert.equal((await expectApi(200, 'GET', '/global/clients')).find(row => row.id === client.id).name, 'Updated fixture global client');
    await expectApi(200, 'DELETE', '/global/clients/' + client.id);
    assert.deepEqual(await expectApi(200, 'GET', '/local/machines'), stockBefore);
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

  const expensesPath = '/global/china-operational-expenses';
  const ordersPath = '/global/china-customer-orders';
  const orderBody = items => ({
    orderDate: '2029-01-01', customerSnapshot: { name: 'Synthetic Textile Works', billingAddress: 'Test billing address' },
    items: items.map(([machineId, qty, unitPrice]) => ({ machineId, qty, unitPrice }))
  });
  const approval = (order, fields = {}) => ({
    revision: order.revision, approvalDate: '2029-01-02', saleDate: '2029-01-02',
    paymentStatus: 'CREDIT', paidAmountLkr: 0, ...fields
  });
  const expenseBody = fields => ({ expenseDate: '2029-01-04', category: 'Workshop "fixture"', title: '=SUM(1)',
    amountLkr: 100000, allocationScope: 'UNALLOCATED', ...fields });
  const createExpense = (fields, options) => expectApi(201, 'POST', expensesPath,
    expenseBody({ paidAmountLkr: 0, paymentStatus: 'UNPAID', ...fields }), options);
  const editOrder = (order, items) => ({
    revision: order.revision, orderDate: order.orderDate, customerSnapshot: order.customerSnapshot,
    items: items.map(([id, machineId, qty, unitPrice]) => ({ id, machineId, qty, unitPrice }))
  });

  test('China expenses reconcile accrual, actual cash dates, partner shares, edits and voids', async () => {
    await createMachine('CHINA-FINANCE', 2);
    await expectApi(201, 'POST', '/global/sales', { machineId: 'CHINA-FINANCE', qty: 1, date: '2029-01-03',
      unitPrice: 1500000, frozenUnitCost: 1000000 });
    const month = key => `${expensesPath}/summary?start=2029-${key}-01&end=2029-${key}-28`;
    const original = (await expectApi(200, 'GET', month('01'))).selected;
    const localExpenses = await expectApi(200, 'GET', '/local/expenses');
    assert.equal(original.grossProfit, 500000);
    assert.equal(original.netProfit, 500000);
    const key = randomUUID();
    let expense = await createExpense({}, { key });
    assert.equal((await createExpense({}, { key })).id, expense.id);
    assert.equal((await expectApi(200, 'GET', expensesPath)).filter(row => row.id === expense.id).length, 1);
    const endpoint = expensesPath + '/' + expense.id;
    const summarize = async (key = '01') => (await expectApi(200, 'GET', month(key))).selected;
    let summary = await summarize();
    assert.equal(summary.netProfit, 400000);
    assert.equal(summary.unallocated, 100000);
    assert.equal(summary.cashPaid, 0);
    assert.equal(summary.outstanding, 100000);
    const candidates = await Promise.all([120000, 120000].map(amountLkr =>
      api('PUT', endpoint, expenseBody({ revision: expense.revision, amountLkr }))));
    assert.deepEqual(candidates.map(response => response.status).sort(), [200, 409]);
    expense = candidates.find(response => response.status === 200).body;
    assert.equal((await summarize()).netProfit, 380000);
    const pay = { revision: expense.revision, amountLkr: 120000, paymentDate: '2029-02-03', paymentMethod: 'Bank Transfer', paymentReference: 'OPERATING-REF' };
    const paymentKey = randomUUID();
    expense = await expectApi(200, 'POST', endpoint + '/payments', pay, { key: paymentKey });
    assert.equal((await expectApi(200, 'POST', endpoint + '/payments', pay, { key: paymentKey })).paymentHistory.length, 1);
    assert.equal((await summarize()).netProfit, 380000);
    assert.equal((await summarize()).cashPaid, 0);
    assert.equal((await summarize('02')).cashPaid, 120000);
    expense = await expectApi(200, 'PUT', endpoint,
      expenseBody({ revision: expense.revision, amountLkr: 120000, expenseDate: '2029-02-03', allocationScope: 'SHARED',
        anujayaPercent: 60, globalPercent: 40 }));
    assert.equal((await summarize()).netProfit, 500000);
    summary = await summarize('02');
    assert.equal(summary.netProfit, -120000);
    assert.equal(summary.anujaya, 72000);
    assert.equal(summary.global, 48000);
    const global = await createExpense({ amountLkr: 10000, expenseDate: '2029-02-03', allocationScope: 'GLOBAL' });
    const local = await createExpense({ amountLkr: 0.01, expenseDate: '2029-02-03', allocationScope: 'ANUJAYA' });
    assert.equal(global.globalExpenseLkr, 10000);
    assert.equal(local.anujayaExpenseLkr, 0.01);
    assert.equal((await expectApi(200, 'GET', month('01'))).allTime.incurred, 130000.01);
    const voidKey = randomUUID();
    const payload = { revision: expense.revision, reason: 'Synthetic correction' };
    expense = await expectApi(200, 'DELETE', endpoint, payload, { key: voidKey });
    await expectApi(200, 'DELETE', endpoint, payload, { key: voidKey });
    assert.equal((await summarize('02')).incurred, 10000.01);
    assert.equal((await summarize('02')).cashPaid, 120000);
    await expectApi(200, 'POST', endpoint + '/restore', { revision: expense.revision });
    assert.equal((await summarize('02')).incurred, 130000.01);
    assert.equal((await globalStock('CHINA-FINANCE')).availableStock, 1);
    assert.deepEqual(await expectApi(200, 'GET', '/local/expenses'), localExpenses);
    await expectApi(400, 'POST', expensesPath, expenseBody({ expenseDate: '2029-02-30', paymentStatus: 'UNPAID', paidAmountLkr: 0 }));
    const partner = await expectApi(200, 'POST', '/auth/login', { role: 'PARTNER', pin: process.env.PARTNER_ACCESS_PIN });
    await expectApi(403, 'GET', expensesPath, undefined, { token: partner.token });
    await expectApi(403, 'GET', ordersPath, undefined, { token: partner.token });
    assert.equal((await expectApi(200, 'GET', '/global/inventory', undefined, { token: partner.token }))
      .expenseTotals.incurred, 130000.01);

    const shipment = await createShipment('CHINA-COST-DUP', [['FIXTURE-ITEM', 'CHINA-FINANCE', 1]]);
    await expectApi(200, 'POST', '/global/china-shipments/' + shipment.id + '/customs-expenses',
      { category: 'Port Clearing Charges', actualLkr: 4000, reference: 'Customs-4000' });
    await expectApi(409, 'POST', expensesPath, expenseBody({ expenseDate: '2029-02-03', amountLkr: 4000,
      paymentStatus: 'PAID', paidAmountLkr: 4000, paymentMethod: 'Cash', paymentDate: '2029-02-03', paymentReference: ' customs-4000 ' }));
    await createExpense({ expenseDate: '2029-03-03', amountLkr: 2500, costReference: 'ORIGINAL-OP-REF' });
    await expectApi(409, 'POST', '/global/china-shipments/' + shipment.id + '/supplier-payments',
      { trxId: 'original-op-ref', paymentDate: '2029-03-03', settledLkr: 2500 });
    await mongoose.disconnect();
    assert.equal(await connectDB(), true);
    assert.equal((await expectApi(200, 'GET', endpoint)).status, 'ACTIVE');
  });

  test('three-line order approves once, allocates payments exactly and reprints frozen snapshots', async () => {
    for (const [id, qty] of [['ORDER-A', 46], ['ORDER-B', 20], ['ORDER-C', 15]]) {
      await expectApi(201, 'POST', '/global/machines', { id, brand: 'Fixture Brand', model: id, initialStock: qty,
        usdPrice: 100, taxLKR: 1000 });
    }
    const requested = orderBody([['ORDER-A', 5, 100000], ['ORDER-B', 3, 100000], ['ORDER-C', 2, 100000]]);
    let order = await expectApi(201, 'POST', ordersPath, requested);
    const endpoint = ordersPath + '/' + order.id;
    const quote = await expectApi(200, 'GET', endpoint + '/invoice');
    assert.equal(quote.invoiceNo, undefined);
    assert.equal(quote.orderStatus, 'PENDING');
    assert.equal((await globalStock('ORDER-A')).availableStock, 46);
    assert.equal(await mongoose.model('GlobalSale').countDocuments({ sourceOrderId: order.id }), 0);
    order = await expectApi(200, 'PUT', endpoint, editOrder(order, order.items.map(item => [item.id, item.machineId, item.qty, item.unitPrice])));
    assert.equal((await globalStock('ORDER-A')).availableStock, 46);
    const pending = await expectApi(201, 'POST', ordersPath, requested);
    await expectApi(200, 'DELETE', ordersPath + '/' + pending.id, { revision: pending.revision, reason: 'Duplicate request' });
    await expectApi(404, 'GET', ordersPath + '/' + pending.id);
    const approve = approval(order, { paymentStatus: 'PARTIAL', paidAmountLkr: 200000.01,
      paymentMethod: 'Cash', paymentDate: '2029-01-03' });
    const key = randomUUID();
    order = await expectApi(200, 'POST', endpoint + '/approve', approve, { key });
    assert.equal((await expectApi(200, 'POST', endpoint + '/approve', approve, { key })).invoiceNo, order.invoiceNo);
    await expectApi(409, 'POST', endpoint + '/approve', approval(order));
    const linked = () => mongoose.model('GlobalSale').find({ sourceOrderId: order.id }).lean();
    let sales = await linked();
    assert.equal(sales.length, 3);
    assert.equal(sales.reduce((sum, row) => sum + Math.round(row.paidAmount * 100), 0), 20000001);
    for (const [id, gross, available] of [['ORDER-A', 46, 41], ['ORDER-B', 20, 17], ['ORDER-C', 15, 13]]) {
      const stock = await globalStock(id);
      assert.equal(stock.grossStock, gross);
      assert.equal(stock.availableStock, available);
    }
    const salePath = '/global/sales/' + sales[0].id;
    await expectApi(409, 'PUT', salePath, { cancelled: true });
    await expectApi(409, 'DELETE', salePath);
    await expectApi(400, 'POST', '/global/sales', { ...sale('ORDER-A', 1), sourceOrderId: order.id });
    const body = { revision: order.revision, amountLkr: 799999.99, paymentMethod: 'Cash', paymentDate: '2029-01-04' };
    const settleKey = randomUUID();
    order = await expectApi(200, 'POST', endpoint + '/payments', body, { key: settleKey });
    await expectApi(200, 'POST', endpoint + '/payments', body, { key: settleKey });
    assert.equal(order.paymentStatus, 'PAID');
    assert.equal(order.outstandingAmountLkr, 0);
    sales = await linked();
    assert.ok(sales.every(row => row.paymentStatus === 'PAID'));
    assert.equal((await globalStock('ORDER-A')).availableStock, 41);
    const revised = editOrder(order, [[order.items[0].id, 'ORDER-A', 1, 100000]]);
    await expectApi(409, 'POST', endpoint + '/revise', revised);
    await expectApi(409, 'POST', endpoint + '/cancel', { revision: order.revision, reason: 'Paid order requires reversal' });
    const invoice = await expectApi(200, 'GET', endpoint + '/invoice');
    assert.equal(invoice.invoiceNo, order.invoiceNo);
    assert.equal(invoice.items.length, 3);
    assert.equal(invoice.items[0].frozenUnitCost, undefined);
    await expectApi(200, 'PUT', '/global/machines/ORDER-A', { brand: 'Changed brand', usdPrice: 900 });
    await mongoose.disconnect();
    assert.equal(await connectDB(), true);
    assert.deepEqual(await expectApi(200, 'GET', endpoint + '/invoice'), invoice);
    assert.match(invoice.items[0].brand, /Fixture Brand/);
    assert.equal((await linked()).find(row => row.machineId === 'ORDER-A').frozenUnitCost, 32500);
    await createExpense({ expenseDate: '2029-01-04', title: 'Combined fixture', amountLkr: 50000 });
    const combined = await expectApi(200, 'GET', expensesPath + '/summary?start=2029-01-02&end=2029-01-04');
    assert.equal(combined.selected.revenue, 2500000);
    assert.equal(combined.selected.cost, 1325000);
    assert.equal(combined.selected.netProfit, 1125000);
  });

  test('approved credit revisions use net stock movement and cancellation reverses exactly once', async () => {
    let order = await expectApi(201, 'POST', ordersPath, orderBody([['ORDER-A', 5, 50000]]));
    const endpoint = ordersPath + '/' + order.id;
    order = await expectApi(200, 'POST', endpoint + '/approve', approval(order));
    assert.equal(order.outstandingAmountLkr, 250000);
    const cost = order.items[0].frozenUnitCost;
    const line = order.items[0].id;
    const revise = async (sku, qty) => expectApi(200, 'POST', endpoint + '/revise',
      editOrder(order, [[line, sku, qty, 50000]]));
    order = await revise('ORDER-A', 7);
    assert.equal((await globalStock('ORDER-A')).availableStock, 34);
    assert.equal(order.items[0].frozenUnitCost, cost);
    order = await revise('ORDER-A', 3);
    assert.equal((await globalStock('ORDER-A')).availableStock, 38);
    order = await revise('ORDER-B', 3);
    assert.equal((await globalStock('ORDER-A')).availableStock, 41);
    assert.equal((await globalStock('ORDER-B')).availableStock, 14);
    const key = randomUUID();
    const payload = { revision: order.revision, reason: 'Customer withdrew before dispatch' };
    await expectApi(200, 'POST', endpoint + '/cancel', payload, { key });
    await expectApi(200, 'POST', endpoint + '/cancel', payload, { key });
    assert.equal((await globalStock('ORDER-B')).availableStock, 17);
    const invoice = await expectApi(200, 'GET', endpoint + '/invoice');
    assert.equal(invoice.orderStatus, 'CANCELLED');
    assert.equal(invoice.outstandingAmountLkr, 0);
    assert.equal(await mongoose.model('ChinaInvoiceRevision').countDocuments({ orderId: order.id }), 5);
    const dispatched = await expectApi(201, 'POST', ordersPath, orderBody([['ORDER-A', 1, 50000]]));
    const approved = await expectApi(200, 'POST', ordersPath + '/' + dispatched.id + '/approve',
      approval(dispatched, { dispatchDate: '2029-01-02' }));
    await expectApi(409, 'POST', ordersPath + '/' + dispatched.id + '/cancel', { revision: approved.revision, reason: 'Already delivered' });
  });

  test('approved order ownership, payment and monthly expenses reconcile to the same ledger profit', async () => {
    await expectApi(201, 'POST', '/global/machines', { id: 'ORDER-OWN-A', brand: 'Test', model: 'Shared item',
      initialStock: 5, taxLKR: 350000 });
    await expectApi(201, 'POST', '/global/machines', { id: 'ORDER-OWN-B', brand: 'Test', model: 'Global item',
      initialStock: 4, taxLKR: 350000 });
    const shipment = await expectApi(201, 'POST', '/global/china-shipments', {
      id: 'ORDER-OWN-SHIP', shipmentNo: 'ORDER-OWN-SHIP', invoiceNo: 'TEST-ORDER-OWN-SHIP', settlementMode: 'item_ownership',
      items: [
        { id: 'OWN-A', sku: 'ORDER-OWN-A', model: 'Shared item', qtyOrdered: 5, qtyShipped: 4, ownershipCategory: 'SHARED', anujayaProfitShare: 0.6, globalProfitShare: 0.4 },
        { id: 'OWN-B', sku: 'ORDER-OWN-B', model: 'Global item', qtyOrdered: 4, qtyShipped: 3, ownershipCategory: 'GLOBAL_EXCLUSIVE' }
      ]
    });
    const created = await expectApi(201, 'POST', ordersPath, {
      ...orderBody([['ORDER-OWN-A', 1, 500000], ['ORDER-OWN-B', 1, 500000]]), orderDate: '2029-04-01'
    });
    const summaryPath = expensesPath + '/summary?start=2029-04-01&end=2029-04-30';
    await createExpense({ expenseDate: '2029-04-03', amountLkr: 50000, allocationScope: 'CUSTOM', anujayaPercent: 30, globalPercent: 70 });
    assert.equal((await expectApi(200, 'GET', summaryPath)).selected.netProfit, -50000);
    const approved = await expectApi(200, 'POST', ordersPath + '/' + created.id + '/approve', approval(created, {
      approvalDate: '2029-04-04', saleDate: '2029-04-04', paymentStatus: 'PAID', paidAmountLkr: 1000000,
      paymentMethod: 'Bank Transfer', paymentDate: '2029-04-02', warranties: [{ id: created.items[0].id, warranty: 'Fixture warranty' }]
    }));
    assert.equal(approved.outstandingAmountLkr, 0);
    assert.equal(approved.items[0].warranty, 'Fixture warranty');
    const rows = await mongoose.model('GlobalSale').find({ sourceOrderId: created.id }).sort('machineId').lean();
    assert.deepEqual(rows.map(row => [row.anujayaProfitShare, row.globalProfitShare, row.frozenUnitCost]), [[0.6, 0.4, 350000], [0, 1, 350000]]);
    assert.deepEqual(rows.map(row => [row.sourceShipmentId, row.sourceShipmentItemId]), [[shipment.id, 'OWN-A'], [shipment.id, 'OWN-B']]);
    assert.equal(new Set(rows.map(row => row.orderInvoiceNo)).size, 1);
    const { selected } = await expectApi(200, 'GET', summaryPath);
    assert.deepEqual([selected.revenue, selected.cost, selected.grossProfit, selected.incurred, selected.netProfit],
      [1000000, 700000, 300000, 50000, 250000]);
    const [first, second] = rows;
    const a = 150000 * first.anujayaProfitShare + 150000 * second.anujayaProfitShare - selected.anujaya;
    const g = 150000 * first.globalProfitShare + 150000 * second.globalProfitShare - selected.global;
    assert.equal(a + g - selected.unallocated, selected.netProfit);
    const after = await expectApi(200, 'GET', '/global/china-shipments/' + shipment.id);
    assert.deepEqual(after.items, shipment.items);
    const audit = await expectApi(200, 'GET', '/system/export-audit');
    assert.ok(audit.globalModule.customerOrders.some(row => row.id === approved.id));
    assert.ok(audit.globalModule.invoiceRevisions.some(row => row.orderId === approved.id));
    assert.ok(audit.globalModule.operationalExpenses.some(row => row.expenseDate === '2029-04-03'));
    assert.ok(audit.integrityEvents.some(row => row.kind === 'china.order.approve' && row.movement.orderId === approved.id &&
      row.actor && row.operationId && row.movement.revenueDeltaLkr === 1000000));
  });

  test('approval aggregates repeated SKUs, rolls back partial sales and competes safely with standalone sales', async () => {
    await createMachine('ORDER-RACE', 3);
    await createMachine('ORDER-FAIL', 1);
    const impossible = await expectApi(201, 'POST', ordersPath, orderBody([['ORDER-RACE', 1, 100], ['ORDER-FAIL', 2, 100]]));
    await expectApi(409, 'POST', ordersPath + '/' + impossible.id + '/approve', approval(impossible));
    assert.equal((await globalStock('ORDER-RACE')).availableStock, 3);
    const duplicate = await expectApi(201, 'POST', ordersPath, orderBody([['ORDER-RACE', 2, 100], ['ORDER-RACE', 2, 100]]));
    await expectApi(409, 'POST', ordersPath + '/' + duplicate.id + '/approve', approval(duplicate));
    const rollback = await expectApi(201, 'POST', ordersPath, orderBody([['ORDER-RACE', 1, 100], ['ORDER-RACE', 1, 100]]));
    const model = mongoose.model('GlobalSale');
    const create = model.create;
    let writes = 0;
    model.create = async function (...args) {
      if (++writes === 2) throw new Error('Synthetic failure after first linked sale insert');
      return create.apply(this, args);
    };
    try {
      await expectApi(500, 'POST', ordersPath + '/' + rollback.id + '/approve', approval(rollback));
    } finally {
      model.create = create;
    }
    assert.equal(await model.countDocuments({ sourceOrderId: rollback.id }), 0);
    assert.equal(await mongoose.model('ChinaInvoiceRevision').countDocuments({ orderId: rollback.id }), 0);
    assert.equal((await expectApi(200, 'GET', ordersPath + '/' + rollback.id)).orderStatus, 'PENDING');
    assert.equal((await globalStock('ORDER-RACE')).availableStock, 3);
    const contender = await expectApi(201, 'POST', ordersPath, orderBody([['ORDER-RACE', 3, 100]]));
    const results = await Promise.all([
      api('POST', ordersPath + '/' + rollback.id + '/approve', approval(rollback)),
      api('POST', ordersPath + '/' + contender.id + '/approve', approval(contender)),
      api('POST', '/global/sales', sale('ORDER-RACE', 3))
    ]);
    assert.equal(results.filter(result => result.status === 200 || result.status === 201).length, 1);
    assert.equal(results.filter(result => result.status === 409).length, 2);
    assert.ok((await globalStock('ORDER-RACE')).availableStock >= 0);
  });

  test('real server entry point reads posted records from the isolated replica set', async () => {
    const port = await getPort();
    const db = new URL(process.env.MONGO_URI);
    assert.equal(db.hostname, '127.0.0.1');
    assert.equal(db.pathname, '/' + testDatabase);
    const child = spawn(process.execPath, [path.join(__dirname, '../server.js')], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(port), ENABLE_ALERT_CRON: 'false' }
    });
    let log = '';
    child.stdout.on('data', data => { log += data; });
    child.stderr.on('data', data => { log += data; });
    const root = 'http://127.0.0.1:' + port + '/api';
    try {
      let ready = false;
      for (let iteration = 0; iteration < 45 && !ready && child.exitCode === null; iteration++) {
        const response = await fetch(root + '/system/readiness').catch(() => null);
        ready = response?.ok;
        if (!ready) await delay(200);
      }
      assert.ok(ready, log);
      const headers = { Authorization: 'Bearer ' + adminToken };
      const order = await mongoose.model('ChinaCustomerOrder').findOne({ orderStatus: 'APPROVED', paidAmountLkr: 1000000 }).lean();
      const response = await fetch(root + ordersPath + '/' + order.id + '/invoice', { headers });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).invoiceNo, order.invoiceNo);
      const expenses = await fetch(root + expensesPath, { headers });
      assert.equal(expenses.status, 200);
      assert.ok((await expenses.json()).some(row => row.title === 'Combined fixture'));
      assert.doesNotMatch(log, /Initialization failed|Unable to establish MongoDB/);
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill();
        await exited;
      }
    }
  });

  test('Chromium verifies the new forms, filtered export and multipage A4 printing',
    { skip: !process.env.ERP_TEST_CHROMIUM, timeout: 70000 }, async () => {
      const { startBrowser } = require('../test-support/chromiumSmoke');
      const { user, token } = await expectApi(200, 'POST', '/auth/login', {
        role: 'ADMIN', path: 'global', password: process.env.ADMIN_INITIAL_PASSWORD
      });
      const browser = await startBrowser(process.env.ERP_TEST_CHROMIUM, path.join(directory, 'china-browser-profile'));
      await browser.command('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1240, deviceScaleFactor: 1, mobile: false });
      const doc = "document.querySelector('#printable-document')";
      const inDialog = "document.querySelector('dialog[open]')";
      const set = (label, value, index = 0) => browser.evaluate(`(() => {
        const labels = [...document.querySelectorAll('dialog[open] label')].filter(node =>
          node.querySelector('span')?.textContent === ${JSON.stringify(label)});
        const node = labels[${index}]?.querySelector('input,select,textarea');
        if (!node) throw new Error('Missing form field');
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, ${JSON.stringify(value)});
        node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      })()`);
      const clickIn = (container, label) => browser.evaluate(`[...(${container}).querySelectorAll('button')].find(node =>
        node.textContent.trim() === ${JSON.stringify(label)}).click()`);
      const waitRow = value => `[...document.querySelectorAll('tbody tr')].find(node => node.innerText.includes(${JSON.stringify(value)}))`;
      const screenshot = async name => {
        if (!process.env.ERP_TEST_ARTIFACTS) return;
        const target = path.resolve(process.env.ERP_TEST_ARTIFACTS);
        await fs.mkdir(target, { recursive: true });
        const { data } = await browser.command('Page.captureScreenshot', { format: 'png' });
        await fs.writeFile(path.join(target, name + '.png'), Buffer.from(data, 'base64'));
      };
      try {
        await browser.command('Page.addScriptToEvaluateOnNewDocument', { source:
          `sessionStorage.setItem('consortium_erp_user', ${JSON.stringify(JSON.stringify(user))});
           sessionStorage.setItem('consortium_erp_token', ${JSON.stringify(token)});
           sessionStorage.setItem('consortium_erp_path', 'global');` });
        await browser.command('Page.navigate', { url: base.replace(/\/api$/, '') });
        await browser.click('China Import & Finance');
        await browser.click('Operational Expenses');
        await browser.waitFor("!document.querySelector('main')?.innerText.includes('Loading expenses')");
        await browser.click('Add expense');
        await set('Expense category', 'Browser custom category');
        await set('Expense title', '=Browser fiscal fixture');
        await set('Expense amount (LKR)', '10000.25');
        await set('Allocation', 'UNALLOCATED');
        await clickIn(inDialog, 'Add expense');
        await browser.waitFor(waitRow('=Browser fiscal fixture') + '?.innerText');
        await screenshot('operational-expenses');
        await browser.evaluate(`(() => {
          const original = URL.createObjectURL;
          URL.createObjectURL = blob => {
            blob.text().then(text => { window.exportedChinaCSV = text; });
            return original.call(URL, blob);
          };
        })()`);
        await browser.click('Export CSV');
        await browser.waitFor('Boolean(window.exportedChinaCSV)');
        const csv = await browser.evaluate('window.exportedChinaCSV');
        assert.match(csv, /"'=Browser fiscal fixture"/);
        assert.doesNotMatch(csv, /Combined fixture/);
        await browser.click('Print report');
        await browser.waitFor(doc + "?.innerText.includes('=Browser fiscal fixture')");
        assert.match(await browser.evaluate(doc + '.innerText'), /ANUJAYA ENTERPRISES/);
        assert.doesNotMatch(await browser.evaluate(doc + '.innerText'), /Combined fixture|CHINA\) CONSORTIUM/);
        await screenshot('operational-expense-report');
        await browser.click('Close preview');

        await browser.click('Customer Orders');
        await browser.waitFor("!document.querySelector('main')?.innerText.includes('Loading customer orders')");
        await browser.click('New order');
        await set('Customer name', 'Browser order fixture');
        await set('Machine SKU (line 1)', 'ORDER-A');
        await set('Unit selling price (LKR)', '100000.25');
        await clickIn(inDialog, 'Add machine line');
        await set('Machine SKU (line 2)', 'ORDER-B');
        await set('Unit selling price (LKR)', '120000', 1);
        await clickIn(inDialog, 'New customer order');
        const row = waitRow('Browser order fixture');
        await browser.waitFor(row + "?.innerText.includes('PENDING')");
        await clickIn(row, 'Print');
        await browser.waitFor(doc + "?.innerText.includes('PENDING APPROVAL')");
        assert.equal(await browser.evaluate(doc + '.querySelectorAll("tbody tr").length'), 2);
        await screenshot('pending-order-confirmation');
        await browser.click('Close preview');
        await clickIn(row, 'Approve order');
        await browser.waitFor('Boolean(' + inDialog + ')');
        await set('Payment status', 'CREDIT');
        await clickIn(inDialog, 'Approve order');
        await browser.waitFor(row + "?.innerText.includes('APPROVED')");
        await screenshot('customer-orders');
        await clickIn(row, 'Print');
        await browser.waitFor(doc + "?.innerText.includes('COMMERCIAL INVOICE')");
        const printed = await browser.evaluate(doc + '.innerText');
        assert.match(printed, /ANUJAYA ENTERPRISES/);
        assert.match(printed, /220,000\.25/);
        assert.doesNotMatch(printed, /PENDING APPROVAL|CHINA\) CONSORTIUM|Frozen cost/);
        await screenshot('multi-item-invoice');
        const orderNo = await browser.evaluate('(' + row + ').cells[0].innerText');
        await browser.click('Close preview');
        await browser.click('Sales & Invoices');
        const linked = waitRow(orderNo);
        await browser.waitFor(linked + '?.innerText');
        await browser.evaluate('(' + linked + ').querySelector("button[title*=Print]").click()');
        await browser.waitFor(doc + "?.innerText.includes('COMMERCIAL INVOICE')");
        assert.equal(await browser.evaluate(doc + '.querySelectorAll("tbody tr").length'), 2);
        await browser.click('Close preview');
        await clickIn(linked, 'View order');
        await browser.waitFor(inDialog + "?.innerText.includes('Browser order fixture')");
        await clickIn(inDialog, 'Close');

        const machine = await createMachine('ORDER-PRINT', 60);
        const many = await expectApi(201, 'POST', ordersPath, orderBody(
          Array.from({ length: 48 }, () => [machine.id, 1, 50000])));
        const approved = await expectApi(200, 'POST', ordersPath + '/' + many.id + '/approve', approval(many));
        await browser.click('Refresh');
        const manyRow = waitRow(approved.orderNo);
        await browser.waitFor(manyRow + "?.innerText.includes('APPROVED')");
        await clickIn(manyRow, 'Print');
        await browser.waitFor(doc + '?.querySelectorAll("tbody tr").length === 48');
        const { data } = await browser.command('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
        const pdf = Buffer.from(data, 'base64');
        assert.ok((pdf.toString('latin1').match(/\/Type\s*\/Page\b/g) || []).length > 1);
        if (process.env.ERP_TEST_ARTIFACTS) await fs.writeFile(path.join(process.env.ERP_TEST_ARTIFACTS, 'multi-page-invoice.pdf'), pdf);
        await browser.click('Close preview');

        const assertCompanyHeading = async () => {
          assert.equal(await browser.evaluate(doc + '.querySelector("h1").innerText.trim()'), 'ANUJAYA ENTERPRISES');
          assert.doesNotMatch(await browser.evaluate(doc + '.innerText'), /& GLOBAL ENTERPRISES \(CHINA\) CONSORTIUM/i);
        };
        await browser.click('Print A4 Audit Statement');
        await browser.waitFor(doc + "?.innerText.includes('FINANCIAL AUDIT STATEMENT')");
        await assertCompanyHeading();
        await browser.evaluate(doc + '.parentElement.parentElement.querySelector("[class*=\\"print:hidden\\"] button:last-child").click()');
        await browser.click('Sales & Invoices');
        const legacy = waitRow('CHINA-FINANCE');
        await browser.waitFor(legacy + '?.innerText');
        await browser.evaluate('(' + legacy + ').querySelector("button[title*=Print]").click()');
        await browser.waitFor(doc + "?.innerText.toUpperCase().includes('COMMERCIAL TAX INVOICE')");
        await assertCompanyHeading();
        await browser.evaluate(doc + '.parentElement.querySelector(".no-print button:last-child").click()');

        await browser.click('50/50 Equity Audit');
        await browser.click('Print settlement summary');
        await browser.waitFor(doc + "?.innerText.includes('Partner settlement summary')");
        await assertCompanyHeading();
        assert.match(await browser.evaluate(doc + '.innerText'), /Global Enterprises/);
      } finally {
        await browser.stop();
      }
    });

  const spareAdmin = '/spare-parts/admin';
  const spareYard = '/spare-parts/yard';
  const spareAuth = '/spare-parts/auth';
  const spareModels = require('../models/spareParts');
  const { businessDay: spareDay } = require('../services/sparePartInventory');
  const spareCredentials = {
    KOSGAMA: { initial: '8' + String(require('node:crypto').randomInt(100, 1000)), secret: 'Test-Ksg-' + randomBytes(12).toString('hex') },
    AVISSAWELLA: { initial: '9' + String(require('node:crypto').randomInt(100, 1000)), secret: 'Test-Avs-' + randomBytes(12).toString('hex') }
  };
  let kosgama, avissawella, partA, partB, paidSale;
  const loginYard = (yard, credential, status = 200) => expectApi(status, 'POST', spareAuth + '/login', { yard, credential }, { token: null });
  const central = () => expectApi(200, 'GET', spareAdmin + '/inventory');
  const findPart = async sku => (await central()).find(part => part.sku === sku);
  const createPart = (sku, opening, fields = {}) => expectApi(201, 'POST', spareAdmin + '/products', {
    sku, name: 'Fixture ' + sku, category: 'Custom fixture category', purchasePrice: 100, wholesalePrice: 130, retailPrice: 150,
    ...(opening && { opening: { date: spareDay(), ...opening } }), ...fields
  });
  const cartLine = (part, quantity, mode = 'Retail', expectedPrice = (mode === 'Retail' ? part.retailMinor : part.wholesaleMinor) / 100) =>
    ({ productId: part.id, quantity, mode, expectedPrice });
  const cashSale = (items, tendered = 10000) => ({ items, paymentMethod: 'Cash', tendered });
  const limited = token => ({ token });

  test('spare yard bootstrap, reset and session versions preserve legacy permissions', async () => {
    for (const [yard, credentials] of Object.entries(spareCredentials)) {
      process.env['SPARE_' + yard + '_INITIAL_PIN'] = credentials.initial;
      const provisional = await loginYard(yard, credentials.initial);
      assert.equal(provisional.user.setupRequired, true);
      await expectApi(403, 'GET', spareYard + '/inventory', undefined, limited(provisional.token));
      await expectApi(400, 'POST', spareAuth + '/setup',
        { newPassword: credentials.initial, confirmPassword: credentials.initial }, limited(provisional.token));
      await expectApi(200, 'POST', spareAuth + '/setup',
        { newPassword: credentials.secret, confirmPassword: credentials.secret }, limited(provisional.token));
      await expectApi(401, 'GET', spareAuth + '/session', undefined, limited(provisional.token));
    }
    await loginYard('AVISSAWELLA', spareCredentials.KOSGAMA.secret, 401);
    kosgama = (await loginYard('KOSGAMA', spareCredentials.KOSGAMA.secret)).token;
    avissawella = (await loginYard('AVISSAWELLA', spareCredentials.AVISSAWELLA.secret)).token;
    for (const route of ['/global/sales', '/global/machines', '/global/china-customer-orders', '/global/china-operational-expenses',
      '/global/china-shipments', '/global/disbursements', '/local/machines', '/local/customers', '/local/payments', '/local/config',
      '/admin/company-settings', '/system/export-audit', spareAdmin + '/inventory', spareAdmin + '/yard-accounts']) {
      await expectApi(401, 'GET', route, undefined, limited(kosgama));
    }
    await expectApi(403, 'GET', spareYard + '/inventory?yard=AVISSAWELLA', undefined, limited(kosgama));
    await expectApi(403, 'GET', spareYard + '/inventory');
    const partner = await expectApi(200, 'POST', '/auth/login', { role: 'PARTNER', pin: process.env.PARTNER_ACCESS_PIN });
    await expectApi(200, 'GET', '/global/inventory', undefined, limited(partner.token));
    await expectApi(403, 'GET', spareAdmin + '/inventory', undefined, limited(partner.token));
    const accounts = await expectApi(200, 'GET', spareAdmin + '/yard-accounts');
    assert.ok(accounts.every(account => account.configured && !account.setupRequired));
    assert.ok(accounts.every(account => !Object.hasOwn(account, 'passwordHash')));
    for (const account of accounts) {
      const credentials = spareCredentials[account.yard];
      const next = 'Replacement-' + randomBytes(12).toString('hex');
      const oldToken = account.yard === 'KOSGAMA' ? kosgama : avissawella;
      await expectApi(200, 'POST', spareAdmin + '/yard-accounts/' + account.yard + '/change-password',
        { revision: account.revision, enabled: true, currentPassword: process.env.ADMIN_INITIAL_PASSWORD,
          newPassword: next, confirmPassword: next });
      await expectApi(401, 'GET', spareAuth + '/session', undefined, limited(oldToken));
      await loginYard(account.yard, credentials.secret, 401);
      credentials.secret = next;
      const nextToken = (await loginYard(account.yard, next)).token;
      if (account.yard === 'KOSGAMA') {
        kosgama = nextToken;
        await expectApi(200, 'GET', spareAuth + '/session', undefined, limited(avissawella));
      } else {
        avissawella = nextToken;
        await expectApi(200, 'GET', spareAuth + '/session', undefined, limited(kosgama));
      }
    }
    await mongoose.disconnect();
    assert.equal(await connectDB(), true);
    await expectApi(200, 'GET', spareAuth + '/session', undefined, limited(kosgama));
  });

  test('spare catalog allocates only incoming units and keeps inventory events atomic', async () => {
    partA = await createPart('SP-BELT', { total: 50 }, { barcode: 'SPARE-FIXTURE-001' });
    partB = await createPart('SP-NEEDLE', { total: 51 }, { purchasePrice: 80, retailPrice: 170 });
    await createPart('SP-ONE-YARD', { total: 50, kosgama: 35, avissawella: 15 });
    await createPart('SP-SECOND-ONLY', { total: 1, kosgama: 0, avissawella: 1 });
    const target = await findPart(partA.sku);
    assert.deepEqual(Object.values(target.balances).map(row => row.quantity), [25, 25]);
    assert.equal((await findPart(partB.sku)).balances.KOSGAMA.quantity, 26);
    assert.equal((await findPart('SP-ONE-YARD')).balances.KOSGAMA.quantity, 35);
    for (const avissawella of [14, 16]) {
      await expectApi(400, 'POST', spareAdmin + '/stock-receipts', { productId: partA.id, total: 50, kosgama: 35, avissawella,
        purchasePrice: 100, date: spareDay() });
    }
    const receipt = { productId: partB.id, total: 20, kosgama: 4, avissawella: 16, purchasePrice: 100, date: spareDay() };
    const key = randomUUID();
    const posted = await expectApi(201, 'POST', spareAdmin + '/stock-receipts', receipt, { key });
    assert.equal((await expectApi(201, 'POST', spareAdmin + '/stock-receipts', receipt, { key })).id, posted.id);
    const before = await findPart(partB.sku);
    assert.equal(before.quantity, 71);
    assert.equal(before.balances.KOSGAMA.quantity, 30);
    assert.equal(before.balances.KOSGAMA.valueMinor, 26 * 8000 + 4 * 10000);
    const transfer = { productId: partB.id, source: 'KOSGAMA', destination: 'AVISSAWELLA', quantity: 10,
      date: spareDay(), reason: 'Synthetic branch transfer' };
    const moved = await expectApi(201, 'POST', spareAdmin + '/stock-transfers', transfer);
    assert.equal(moved.valueMinor, Math.floor(before.balances.KOSGAMA.valueMinor * 10 / 30));
    const after = await findPart(partB.sku);
    assert.equal(after.quantity, before.quantity);
    assert.equal(after.balances.AVISSAWELLA.valueMinor, before.balances.AVISSAWELLA.valueMinor + moved.valueMinor);
    await expectApi(409, 'POST', spareAdmin + '/stock-transfers', { ...transfer, quantity: 1000 });
    await expectApi(401, 'POST', spareAdmin + '/stock-adjustments', {}, limited(kosgama));
    const stockRows = await expectApi(200, 'GET', spareYard + '/inventory', undefined, limited(kosgama));
    assert.equal(stockRows.some(row => row.sku === 'SP-SECOND-ONLY'), false);
    assert.ok(stockRows.every(row => !row.balances && !Object.hasOwn(row, 'supplier') && !Object.hasOwn(row, 'purchaseMinor')));
    const other = await expectApi(200, 'GET', spareYard + '/inventory', undefined, limited(avissawella));
    assert.equal(other.find(row => row.sku === 'SP-SECOND-ONLY').quantity, 1);

    const movement = spareModels.Movement.create;
    let calls = 0;
    spareModels.Movement.create = async function (...args) {
      if (++calls === 2) throw new Error('Synthetic receipt failure');
      return movement.apply(this, args);
    };
    try {
      await expectApi(500, 'POST', spareAdmin + '/stock-receipts', { ...receipt, kosgama: 10, avissawella: 10 });
    } finally {
      spareModels.Movement.create = movement;
    }
    assert.deepEqual((await findPart(partB.sku)).balances, after.balances);
  });

  test('multi-item checkout is authoritative, idempotent and isolated by yard', async () => {
    const payload = cashSale([cartLine(partA, 3), cartLine(partA, 1), cartLine(partB, 2, 'Wholesale')], 1000);
    const key = randomUUID();
    paidSale = await expectApi(201, 'POST', spareYard + '/sales', payload, { token: kosgama, key });
    assert.equal((await expectApi(201, 'POST', spareYard + '/sales', payload, { token: kosgama, key })).id, paidSale.id);
    assert.equal(paidSale.revenueMinor, 86000);
    assert.equal(paidSale.paidMinor, 86000);
    assert.equal(paidSale.changeMinor, 14000);
    assert.equal(paidSale.lines.length, 3);
    const afterK = await findPart(partA.sku);
    assert.equal(afterK.balances.KOSGAMA.quantity, 21);
    assert.equal(afterK.balances.AVISSAWELLA.quantity, 25);
    const av = await expectApi(201, 'POST', spareYard + '/sales', {
      items: [cartLine(partA, 3)], paymentMethod: 'Card', paid: 450, paymentReference: 'SYNTHETIC-CARD'
    }, limited(avissawella));
    assert.equal((await findPart(partA.sku)).quantity, 43);
    assert.equal((await findPart(partA.sku)).balances.AVISSAWELLA.quantity, 22);
    await expectApi(404, 'GET', spareYard + '/sales/' + av.id + '/bill', undefined, limited(kosgama));
    await expectApi(404, 'GET', spareYard + '/sales/' + paidSale.id, undefined, limited(avissawella));
    const billEndpoint = spareYard + '/sales/' + paidSale.id + '/bill';
    const bill = await expectApi(200, 'GET', billEndpoint, undefined, limited(kosgama));
    assert.equal(bill.billNo, paidSale.billNo);
    assert.ok(bill.lines.every(line => !('costMinor' in line)));
    await expectApi(400, 'POST', spareYard + '/sales', { ...payload, yard: 'AVISSAWELLA' }, limited(kosgama));
    await expectApi(409, 'POST', spareYard + '/sales', cashSale([cartLine(partA, 1, 'Retail', 1)]), limited(kosgama));
    await expectApi(400, 'POST', spareYard + '/sales', cashSale([cartLine(partA, 1)], 1), limited(kosgama));
    await expectApi(409, 'POST', spareYard + '/sales', cashSale([cartLine(partA, 1), cartLine(partB, 1000)]), limited(kosgama));
    assert.deepEqual((await expectApi(200, 'GET', billEndpoint, undefined, limited(kosgama))), bill);
    assert.equal((await findPart(partA.sku)).quantity, 43);
    const race = await createPart('SP-RACE', { total: 2, kosgama: 2, avissawella: 0 });
    const results = await Promise.all(Array.from({ length: 2 }, () =>
      api('POST', spareYard + '/sales', cashSale([cartLine(race, 2)]), limited(kosgama))));
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    assert.equal((await findPart(race.sku)).quantity, 0);

    const movement = spareModels.Movement.create;
    let writes = 0;
    spareModels.Movement.create = async function (...args) {
      if (++writes === 2) throw new Error('Synthetic checkout failure');
      return movement.apply(this, args);
    };
    try {
      await expectApi(500, 'POST', spareYard + '/sales', payload, limited(kosgama));
    } finally {
      spareModels.Movement.create = movement;
    }
    assert.equal((await findPart(partA.sku)).quantity, 43);
  });

  test('spare returns, valuation and profit reports retain historical prices and payments', async () => {
    const edit = { sku: partA.sku, barcode: partA.barcode, name: 'Updated fixture belt', category: partA.category,
      purchasePrice: 200, retailPrice: 180, wholesalePrice: 140, revision: partA.revision };
    const current = await expectApi(200, 'PUT', spareAdmin + '/products/' + partA.id, edit);
    assert.equal((await findPart(partA.sku)).quantity, 43);
    const original = await expectApi(200, 'GET', spareYard + '/sales/' + paidSale.id, undefined, limited(kosgama));
    assert.equal(original.lines.find(line => line.productId === partA.id).unitPriceMinor, 15000);
    assert.equal(original.lines.find(line => line.productId === partA.id).unitCostMinor, 10000);
    const line = original.lines.find(line => line.productId === partA.id && line.quantity === 3);
    const payload = { revision: original.revision, type: 'RETURN', date: spareDay(), reason: 'Synthetic return',
      lines: [{ lineId: line.id, quantity: 1, sellable: true }] };
    const key = randomUUID();
    const endpoint = spareAdmin + '/sales/' + paidSale.id + '/returns';
    const correction = await expectApi(201, 'POST', endpoint, payload, { key });
    await expectApi(201, 'POST', endpoint, payload, { key });
    assert.equal(correction.refundedMinor, 0);
    assert.equal((await findPart(partA.sku)).quantity, 44);
    await expectApi(200, 'POST', spareAdmin + '/returns/' + correction.id + '/refunds',
      { amount: 150, revision: correction.revision, date: spareDay(), method: 'Cash' });
    await expectApi(409, 'POST', endpoint, { ...payload, revision: 2, lines: [{ lineId: line.id, quantity: 3, sellable: true }] });
    await expectApi(201, 'POST', endpoint, { ...payload, revision: 2, lines: [{ lineId: line.id, quantity: 1, sellable: false }] });
    assert.equal((await findPart(partA.sku)).quantity, 44);
    const single = (await expectApi(200, 'GET', spareYard + '/sales', undefined, limited(avissawella))).rows[0];
    await expectApi(401, 'POST', spareAdmin + '/sales/' + single.id + '/returns', {}, limited(avissawella));
    const voided = await expectApi(201, 'POST', spareAdmin + '/sales/' + single.id + '/returns', { type: 'VOID',
      revision: single.revision, date: spareDay(), reason: 'Voided fixture',
      lines: single.lines.map(row => ({ lineId: row.id, quantity: row.quantity, sellable: true })) });
    assert.equal(voided.revenueMinor, single.revenueMinor);
    assert.equal((await findPart(partA.sku)).balances.AVISSAWELLA.quantity, 25);
    const archive = await expectApi(200, 'DELETE', spareAdmin + '/products/' + partA.id, { revision: current.revision });
    assert.equal(archive.archived, true);
    assert.equal((await expectApi(200, 'GET', spareYard + '/sales/' + paidSale.id + '/bill', undefined, limited(kosgama))).billNo, paidSale.billNo);
    const verify = await expectApi(200, 'GET', spareAdmin + '/reconciliation');
    assert.deepEqual(verify.discrepancies, []);
    const audit = await expectApi(200, 'GET', '/system/export-audit');
    assert.ok(audit.spareParts.inventoryEvents.length);
    assert.ok(audit.spareParts.corrections.length);
    assert.ok(audit.integrityEvents.some(event => event.kind === 'spare.yard-credential.reset'));
    assert.doesNotMatch(JSON.stringify(audit), /passwordHash|tokenSecret/);
  });

  test('monthly maintenance sums separate positive yard months and retains losses', async () => {
    const monthFixture = (yard, date, revenueMinor, costMinor) => ({
      id: randomUUID(), billNo: randomUUID(), yard, date, revenueMinor, costMinor, status: 'COMPLETED', quantity: 1,
      paymentMethod: 'Cash', lines: [{ mode: 'Retail', quantity: 1, revenueMinor, costMinor }]
    });
    await spareModels.Sale.create([
      monthFixture('KOSGAMA', '2031-01-04', 25000000, 15000000),
      monthFixture('AVISSAWELLA', '2031-01-04', 35000000, 20000000),
      monthFixture('KOSGAMA', '2031-02-05', 10000, 810000)
    ]);
    const summary = await expectApi(200, 'GET', spareAdmin + '/reports?start=2031-01-01&end=2031-02-28');
    assert.equal(summary.combined.maintenanceMinor, 1250000);
    assert.equal(summary.yards.KOSGAMA.finalMinor, 8700000);
    assert.equal(summary.yards.AVISSAWELLA.finalMinor, 14250000);
    assert.equal(summary.monthly.find(row => row.month === '2031-02').maintenanceMinor, 0);
    const partial = await expectApi(200, 'GET', spareYard + '/profit?start=2031-01-04&end=2031-01-05', undefined, limited(kosgama));
    assert.deepEqual(Object.keys(partial.yards), ['KOSGAMA']);
    assert.equal(partial.monthly[0].partial, true);
    assert.equal(partial.combined.maintenanceMinor, 500000);
  });

  test('Chromium runs the yard POS, prints both paper sizes, and changes the shared Admin password',
    { skip: !process.env.ERP_TEST_CHROMIUM, timeout: 90000 }, async () => {
      const { startBrowser } = require('../test-support/chromiumSmoke');
      const browser = await startBrowser(process.env.ERP_TEST_CHROMIUM, path.join(directory, 'spare-browser'));
      const artifact = process.env.ERP_TEST_SPARE_ARTIFACTS;
      async function capture(name) {
        if (!artifact) return;
        await fs.mkdir(artifact, { recursive: true });
        const { data } = await browser.command('Page.captureScreenshot', { format: 'png' });
        await fs.writeFile(path.join(artifact, name + '.png'), Buffer.from(data, 'base64'));
      }
      const input = async (selector, value) => {
        const element = 'document.querySelector(' + JSON.stringify(selector) + ')';
        await browser.waitFor('Boolean(' + element + ')');
        await browser.evaluate(`(() => {
          const node = ${element};
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, ${JSON.stringify(value)});
          node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        })()`);
      };
      const url = base.replace(/\/api$/, '');
      const printDocument = "document.querySelector('#printable-document')";
      const newAdminPassword = 'Test-Admin-' + randomBytes(12).toString('hex') + '!';
      const oldAdminPassword = process.env.ADMIN_INITIAL_PASSWORD;
      let changedAdminPassword = false;
      try {
        const part = await createPart('SP-BROWSER', { total: 12 }, { barcode: 'SYNTHETIC-BARCODE', name: 'Fixture browser bearing' });
        await browser.command('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
        await browser.command('Page.navigate', { url });
        await browser.click('Local ERP');
        await input('#erp-login-credential', oldAdminPassword);
        await browser.click('Authenticate & Enter ERP');
        await browser.click('Spare Parts Inventory');
        await browser.waitFor("document.body.innerText.includes('Fixture browser bearing')");
        await capture('central-inventory');
        await browser.click('Company Settings');
        await browser.waitFor("document.body.innerText.includes('Spare Parts Login Management')");
        await capture('yard-login-settings');
        await browser.evaluate("document.querySelector('button[title=\"Logout User\"]').click()");
        await browser.waitFor("Boolean(document.querySelector('#erp-login-credential'))");
        await browser.click('Spare Parts');
        await input('#erp-login-credential', spareCredentials.KOSGAMA.secret);
        await browser.click('Sign in to Spare Parts');
        await browser.click('Cashier POS');
        await browser.waitFor("document.body.innerText.includes('Fixture browser bearing')");
        assert.doesNotMatch(await browser.evaluate('document.body.innerText'), /Rental Operations|Company Settings|Avissawella Yard/);
        await input("input[placeholder='Scan and press Enter']", 'SYNTHETIC-BARCODE');
        await browser.evaluate("document.querySelector('input[placeholder=\"Scan and press Enter\"]').form.requestSubmit()");
        await browser.waitFor("Boolean(document.querySelector('input[aria-label=\"Quantity for Fixture browser bearing\"]'))");
        await browser.evaluate("document.querySelector('button[aria-label=\"Increase Fixture browser bearing\"]').click()");
        await input('#pos-payment', '400');
        await capture('kosgama-pos');
        await browser.click('Complete sale & preview bill');
        await browser.waitFor(printDocument + "?.innerText.includes('Sales Receipt')");
        const text = await browser.evaluate(printDocument + '.innerText');
        assert.match(text, /ANUJAYA ENTERPRISES/);
        assert.match(text, /Kosgama Yard/);
        assert.match(text, /100\.00/);
        assert.doesNotMatch(text, /COGS|profit|maintenance/);
        const dimensions = async expectedWidth => {
          const { data } = await browser.command('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
          const pdf = Buffer.from(data, 'base64');
          const width = Number(/\/MediaBox\s*\[0 0 ([\d.]+)/.exec(pdf.toString('latin1'))?.[1]);
          assert.ok(Math.abs(width - expectedWidth) < 2, 'PDF page width is ' + width);
          return pdf;
        };
        const thermal = await dimensions(226.77);
        await capture('thermal-receipt');
        await input('select:has(option[value=thermal])', 'A4');
        await browser.waitFor(printDocument + "?.innerText.includes('Commercial Invoice')");
        const a4 = await dimensions(595.28);
        if (artifact) {
          await fs.writeFile(path.join(artifact, 'thermal-receipt.pdf'), thermal);
          await fs.writeFile(path.join(artifact, 'a4-invoice.pdf'), a4);
        }
        await browser.click('Close preview');
        await browser.click('Sales History');
        await browser.waitFor("document.body.innerText.includes('KSG-POS-')");
        await browser.click('Sign out');
        await browser.waitFor("Boolean(document.querySelector('#erp-login-credential'))");
        await browser.click('Spare Parts');
        await input('select', 'AVISSAWELLA');
        await input('#erp-login-credential', spareCredentials.AVISSAWELLA.secret);
        await browser.click('Sign in to Spare Parts');
        await browser.click('Spare Parts Inventory');
        await browser.waitFor("document.body.innerText.includes('Fixture browser bearing')");
        assert.match(await browser.evaluate('document.body.innerText'), /Avissawella Yard/);
        await browser.click('Sign out');
        await browser.waitFor("Boolean(document.querySelector('#erp-login-credential'))");
        await browser.click('Global ERP');
        await input('#erp-login-credential', oldAdminPassword);
        await browser.click('Authenticate & Enter ERP');
        await browser.click('Company Settings');
        await browser.waitFor("Boolean(document.querySelector('#admin-current-password'))");
        await input('#admin-current-password', oldAdminPassword);
        await input('#admin-new-password', newAdminPassword);
        await input('#admin-confirm-password', newAdminPassword);
        await browser.evaluate("document.querySelector('#admin-current-password').form.requestSubmit()");
        await browser.waitFor("Boolean(document.querySelector('#erp-login-credential')) && document.body.innerText.includes('Password changed successfully')");
        changedAdminPassword = true;
        await expectApi(401, 'GET', '/auth/session');
        await expectApi(401, 'POST', '/auth/login', { role: 'ADMIN', path: 'local', password: oldAdminPassword });
        const local = await expectApi(200, 'POST', '/auth/login', { role: 'ADMIN', path: 'local', password: newAdminPassword });
        adminToken = local.token;
        process.env.ADMIN_INITIAL_PASSWORD = newAdminPassword;
        const final = await findPart(part.sku);
        assert.equal(final.balances.KOSGAMA.quantity, 4);
        assert.equal(final.balances.AVISSAWELLA.quantity, 6);
        await expectApi(200, 'GET', spareAuth + '/session', undefined, limited(kosgama));
      } finally {
        if (changedAdminPassword) {
          const login = await loginYard('KOSGAMA', spareCredentials.KOSGAMA.secret);
          assert.equal(login.user.yard, 'KOSGAMA');
        }
        await browser.stop();
      }
    });

  test('spare checkout, rate limits and yard credentials survive a server restart', async () => {
    const item = await createPart('SP-PROFIT', { total: 20 });
    const day = spareDay();
    const period = '?start=' + day + '&end=' + day;
    const before = (await expectApi(200, 'GET', spareYard + '/reports' + period, undefined, limited(kosgama))).combined;
    const sale = await expectApi(201, 'POST', spareYard + '/sales',
      cashSale([cartLine(item, 10)], 1500), limited(kosgama));
    const after = (await expectApi(200, 'GET', spareYard + '/reports' + period, undefined, limited(kosgama))).combined;
    assert.equal(after.revenueMinor - before.revenueMinor, 150000);
    assert.equal(after.costMinor - before.costMinor, 100000);
    assert.equal(after.profitMinor - before.profitMinor, 50000);
    assert.equal(after.maintenanceMinor - before.maintenanceMinor, 2500);
    assert.equal(after.finalMinor - before.finalMinor, 47500);

    const port = await getPort();
    const configuredDatabase = new URL(process.env.MONGO_URI);
    assert.equal(configuredDatabase.hostname, '127.0.0.1');
    assert.equal(configuredDatabase.pathname, '/' + testDatabase);
    const child = spawn(process.execPath, [path.join(__dirname, '../server.js')], {
      windowsHide: true, stdio: 'ignore', env: { ...process.env, PORT: String(port), ENABLE_ALERT_CRON: 'false' }
    });
    const root = 'http://127.0.0.1:' + port + '/api';
    try {
      let ready = false;
      for (let index = 0; index < 40 && !ready && child.exitCode === null; index++) {
        ready = (await fetch(root + '/system/readiness').catch(() => null))?.ok;
        if (!ready) await delay(250);
      }
      assert.ok(ready);
      const resume = await fetch(root + spareYard + '/sales/' + sale.id + '/bill', { headers: { Authorization: 'Bearer ' + kosgama } });
      assert.equal(resume.status, 200);
      assert.equal((await resume.json()).billNo, sale.billNo);
      const login = await fetch(root + spareAuth + '/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yard: 'AVISSAWELLA', credential: spareCredentials.AVISSAWELLA.secret }) });
      assert.equal(login.status, 200);
      assert.equal((await login.json()).user.setupRequired, false);
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill();
        await exited;
      }
    }

    await mongoose.disconnect();
    try {
      await expectApi(503, 'POST', spareYard + '/sales', cashSale([cartLine(item, 1)]), limited(kosgama));
    } finally {
      assert.equal(await connectDB(), true);
    }
    assert.equal((await findPart(item.sku)).balances.KOSGAMA.quantity, 0);
    const invalid = 'wrong-' + randomUUID();
    let blocked = false;
    for (let index = 0; index < 13 && !blocked; index++) {
      const outcome = await api('POST', spareAuth + '/login', { yard: 'KOSGAMA', credential: invalid }, { token: null });
      assert.ok([401, 429].includes(outcome.status));
      blocked = outcome.status === 429;
    }
    assert.equal(blocked, true);
    await expectApi(200, 'GET', spareAuth + '/session', undefined, limited(avissawella));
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
        await browser.command('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
          const original = window.fetch.bind(window);
          window.failLocalFleet = true;
          window.failAlerts = true;
          window.failCollections = false;
          window.failCustomers = false;
          window.localLedgerReads = 0;
          window.globalInventoryReads = 0;
          window.fetch = (url, options) => {
            const path = String(url).split('?')[0];
            if (path.endsWith('/local/rental-ledger')) window.localLedgerReads++;
            if (path.endsWith('/global/inventory')) window.globalInventoryReads++;
            if ((window.failLocalFleet && path.endsWith('/local/machines')) ||
                (window.failAlerts && path.endsWith('/alerts/overview')) ||
                (window.failCollections && path.endsWith('/local/payments')) ||
                (window.failCustomers && path.endsWith('/local/customers')) ||
                path.endsWith('/local/rental-ledger')) {
              return Promise.resolve(new Response('{"success":false}', { status: 504 }));
            }
            return original(url, options);
          };
        })()` });
        await browser.command('Page.reload');
        await browser.waitFor("document.querySelector('main')?.innerText.includes('Consortium Executive')");
        await browser.click('Fleet Warehouse');
        await browser.waitFor(`${value('M-STABLE')} === '46'`);
        await browser.waitFor("document.querySelector('main')?.innerText.includes('/local/machines: HTTP 504')");
        assert.equal(await browser.evaluate('window.localLedgerReads'), 0);
        await browser.click('Local Rental ERP (Yard)');
        await browser.click('Operating Expenses');
        await browser.waitFor("[...document.querySelectorAll('main h2')].some(node => node.innerText.includes('Expenses'))");
        await browser.click('Company Settings');
        await browser.waitFor("[...document.querySelectorAll('main h2')].some(node => node.innerText.includes('Settings'))");
        await browser.click('Spare Parts Inventory');
        await browser.waitFor("document.querySelector('main')?.innerText.includes('Fixture browser bearing')");
        assert.equal(await browser.evaluate("[...document.querySelectorAll('main button')].find(button => button.innerText === 'Add new spare part')?.disabled"), true);
        await browser.click('Global Sales ERP (China)');
        await browser.click('Fleet Warehouse');
        await browser.waitFor(`${value('M-STABLE')} === '46'`);
        await browser.waitFor("[...document.querySelectorAll('main button')].some(button => button.innerText === 'Retry now' && !button.disabled)");
        await browser.evaluate("window.failLocalFleet = false; window.dispatchEvent(new Event('online'))");
        await browser.waitFor(`!(${readOnlySource})`);
        assert.equal(await browser.evaluate('window.localLedgerReads'), 0);
        await browser.click('Local Rental ERP (Yard)');
        await browser.click('Kosgama Fleet');
        await browser.waitFor("[...document.querySelectorAll('main h2')].some(node => node.innerText.includes('Rental Machinery Master'))");
        await browser.waitFor("document.querySelector('main')?.innerText.includes('/alerts/overview: HTTP 504')");
        await browser.waitFor("[...document.querySelectorAll('main button')].some(button => button.innerText === 'Retry now' && !button.disabled)");
        await browser.evaluate("window.failCollections = true; window.dispatchEvent(new Event('online'))");
        await browser.waitFor("[...document.querySelectorAll('main button')].some(button => button.innerText === 'Retry Collections Ledger' && !button.disabled)");
        assert.equal(await browser.evaluate(readOnlySource), true);
        const globalReads = await browser.evaluate('window.globalInventoryReads');
        await browser.evaluate("window.failCollections = false");
        await browser.click('Retry Collections Ledger');
        await browser.waitFor(`!(${readOnlySource})`);
        assert.equal(await browser.evaluate('window.globalInventoryReads'), globalReads);
        await browser.evaluate("window.failCustomers = true; window.dispatchEvent(new Event('online'))");
        await browser.waitFor("[...document.querySelectorAll('main button')].some(button => button.innerText === 'Retry Customer records and rental history' && !button.disabled)");
        assert.equal(await browser.evaluate(readOnlySource), true);
        await browser.waitFor("document.querySelector('main')?.innerText.includes('Rental Machinery Master')");
        await browser.click('Operating Expenses');
        await browser.waitFor("document.querySelector('main')?.innerText.includes('Yard Operational & Technician Expenses')");
        await browser.click('Company Settings');
        await browser.waitFor("document.querySelector('main')?.innerText.includes('Company Settings')");
        await browser.evaluate("window.failCustomers = false");
        await browser.click('Retry Customer records and rental history');
        await browser.waitFor(`!(${readOnlySource})`);
        await browser.click('Global Sales ERP (China)');
        await browser.click('Fleet Warehouse');
        await browser.waitFor(`${value('M-STABLE')} === '46'`);
        await browser.evaluate("window.failAlerts = false");
        await browser.evaluate(`(() => {
          const original = window.fetch.bind(window);
          let failOnce = true;
          window.fetch = (url, options) => {
            if (failOnce && String(url).endsWith('/local/machines')) {
              failOnce = false;
              return Promise.resolve(new Response('{"success":false}', { status: 503 }));
            }
            return original(url, options);
          };
          window.dispatchEvent(new Event('online'));
        })()`);
        await browser.waitFor("document.querySelector('main')?.innerText.includes('/local/machines: HTTP 503')");
        assert.equal(await browser.evaluate(value('M-STABLE')), '46');
        await browser.waitFor(`!(${readOnlySource})`);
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
        await delay(300);
        assert.equal(await browser.evaluate(value('M-BROWSER-RACE')), '46');
        await browser.evaluate("window.releaseOlderInventory()");
        await browser.waitFor(`${value('M-BROWSER-RACE')} === '43'`);
        await delay(300);
        assert.equal(await browser.evaluate(value('M-BROWSER-RACE')), '43');
        assert.equal((await globalStock('M-STABLE')).grossStock, 46);
      } finally {
        await browser.stop();
      }
    });

  test('Chromium customer registration and return survive failed and uncertain responses',
    { skip: !process.env.ERP_TEST_CHROMIUM, timeout: 55000 }, async () => {
      const { startBrowser } = require('../test-support/chromiumSmoke');
      const { user, token } = await expectApi(200, 'POST', '/auth/login', {
        role: 'ADMIN', path: 'local', password: process.env.ADMIN_INITIAL_PASSWORD
      });
      const browser = await startBrowser(process.env.ERP_TEST_CHROMIUM, path.join(directory, 'local-crud-browser'));
      const name = 'Browser CRUD Fixture';
      const machineId = 'BROWSER-CRUD-YARD';
      const rentalId = 'BROWSER-CRUD-RENTAL';
      const setInput = async (selector, value) => {
        await browser.waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        await browser.evaluate(`(() => {
          const input = document.querySelector(${JSON.stringify(selector)});
          Object.getOwnPropertyDescriptor(input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
      };
      try {
        await browser.command('Page.addScriptToEvaluateOnNewDocument', { source:
          `sessionStorage.setItem('consortium_erp_user', ${JSON.stringify(JSON.stringify(user))});
           sessionStorage.setItem('consortium_erp_token', ${JSON.stringify(token)});
           sessionStorage.setItem('consortium_erp_path', 'local');` });
        await browser.command('Page.navigate', { url: base.replace(/\/api$/, '') });
        await browser.click('Clients & Fleet Directory');
        await browser.waitFor("!document.body.innerText.includes('Read-only snapshot')");
        await browser.click('Add Client');
        await setInput('input[placeholder="e.g. Serandib Fashion Garments"]', name);
        await setInput('input[placeholder="e.g. CUST-024"]', 'BROWSER-CRUD-CODE');
        await browser.evaluate(`(() => {
          const original = window.fetch.bind(window);
          window.createKeys = [];
          window.fetch = (url, options) => {
            if (String(url).endsWith('/local/customers') && options?.method === 'POST') {
              window.createKeys.push(options.headers['Idempotency-Key']);
              if (window.createKeys.length === 1) return Promise.resolve(new Response('{"success":false,"message":"Fixture temporary timeout"}', { status: 504 }));
            }
            return original(url, options);
          };
        })()`);
        await browser.evaluate("document.querySelector('input[placeholder=\"e.g. Serandib Fashion Garments\"]').closest('form').querySelector('button[type=submit]').click()");
        await browser.waitFor("document.body.innerText.includes('Fixture temporary timeout')");
        assert.equal(await browser.evaluate("document.querySelector('input[placeholder=\"e.g. Serandib Fashion Garments\"]').value"), name);
        await browser.waitFor("!document.body.innerText.includes('Read-only snapshot')");
        await browser.evaluate("document.querySelector('input[placeholder=\"e.g. Serandib Fashion Garments\"]').closest('form').querySelector('button[type=submit]').click()");
        await browser.waitFor("!document.body.innerText.includes('Register New Apparel Client')");
        const keys = await browser.evaluate('window.createKeys');
        assert.equal(keys.length, 2);
        assert.equal(keys[0], keys[1]);
        const customer = (await expectApi(200, 'GET', '/local/customers')).find(row => row.name === name);
        assert.ok(customer);
        await expectApi(201, 'POST', '/local/machines', { id: machineId, machineCode: machineId, brand: 'Test', model: machineId, totalYardStock: 1 });
        await expectApi(200, 'PUT', '/local/customers/' + customer.id, { __v: customer.__v ?? 0, rentals: [
          { machineId: rentalId, yardMachineId: machineId, inventorySource: 'YARD', model: machineId,
            serialNumber: 'BROWSER-CRUD-SN', status: 'Active', rentRate: 500 }
        ] });
        await browser.evaluate("window.dispatchEvent(new Event('online'))");
        await browser.click('Equipment Returns');
        await browser.click('Process Return');
        const customerSelect = `[...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === ${JSON.stringify(customer.id)}))`;
        await browser.waitFor(`Boolean(${customerSelect})`);
        await browser.evaluate(`(() => {
          const select = ${customerSelect};
          select.value = ${JSON.stringify(customer.id)};
          select.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await browser.waitFor(`[...document.querySelectorAll('select')].some(s => s.value === ${JSON.stringify(rentalId)})`);
        await browser.evaluate(`(() => {
          const original = window.fetch.bind(window);
          window.returnKeys = [];
          window.fetch = async (url, options) => {
            if (String(url).endsWith('/local/customers/' + ${JSON.stringify(customer.id)}) && options?.method === 'PUT') {
              window.returnKeys.push(options.headers['Idempotency-Key']);
              const result = await original(url, options);
              if (window.returnKeys.length === 1 && result.ok) return new Response('{"success":false,"message":"Fixture lost response"}', { status: 504 });
              return result;
            }
            return original(url, options);
          };
        })()`);
        await browser.evaluate("[...document.querySelectorAll('button[type=submit]')].find(button => button.textContent.includes('Confirm Return & Issue Official Return Note')).click()");
        await browser.waitFor("document.body.innerText.includes('Fixture lost response')");
        assert.equal(await browser.evaluate("document.body.innerText.toLowerCase().includes('machinery return & fleet de-hire authorization')"), false);
        await browser.waitFor("!document.body.innerText.includes('Read-only snapshot')");
        await browser.evaluate("[...document.querySelectorAll('button[type=submit]')].find(button => button.textContent.includes('Confirm Return & Issue Official Return Note')).click()");
        await browser.waitFor("document.body.innerText.toLowerCase().includes('machinery return & fleet de-hire authorization')");
        const returnKeys = await browser.evaluate('window.returnKeys');
        assert.equal(returnKeys.length, 2);
        assert.equal(returnKeys[0], returnKeys[1]);
        const saved = await expectApi(200, 'GET', '/local/customers/' + customer.id);
        assert.equal(saved.rentals[0].status, 'Returned');
        assert.equal((await expectApi(200, 'GET', '/local/machines')).find(row => row.id === machineId).availableInYard, 1);
        await browser.command('Page.reload');
        await browser.click('Equipment Returns');
        await browser.click('All Periods');
        await browser.waitFor("document.querySelector('main')?.innerText.includes('BROWSER-CRUD-YARD')");
      } finally {
        await browser.stop();
      }
    });

});
