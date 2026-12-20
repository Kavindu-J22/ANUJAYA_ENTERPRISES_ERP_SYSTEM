const { randomUUID } = require('node:crypto');

const GlobalMachine = require('../models/GlobalMachine');
const GlobalClient = require('../models/GlobalClient');
const GlobalSale = require('../models/GlobalSale');
const GlobalDisbursement = require('../models/GlobalDisbursement');
const GlobalConfig = require('../models/GlobalConfig');

const LocalMachine = require('../models/LocalMachine');
const LocalCustomer = require('../models/LocalCustomer');
const LocalPayment = require('../models/LocalPayment');
const LocalPartner = require('../models/LocalPartner');
const LocalExpense = require('../models/LocalExpense');
const LocalConfig = require('../models/LocalConfig');
const AlertLog = require('../models/AlertLog');
const ChinaShipment = require('../models/ChinaShipment');

const { fail, numeric, cleanFields, modelFields, runMutation, transaction, readInventorySnapshot, lockLocalInventory, getAuditEvents } = require('../services/integrity');
const { idQuery: toIdQuery, grossStock, activeSold, saleFields, globalMachineFields, checkSaleMovement } = require('../services/globalInventory');
const { allocations, loadYardSnapshot, loadYardAllocations, validateAllocations, prepareRentals, auditAllocationChanges } = require('../services/localInventory');
const { customerProjection } = require('../services/customerProjection');
const { withSummary, receiveChinaShipmentStock } = require('../services/chinaInventory');

function replayDocument(Model) {
  return { replay: (id, session) => Model.findOne({ id }).session(session || null).lean() };
}

const replayCustomer = {
  replay: (id, session) => LocalCustomer.findOne({ id }).select(customerProjection).session(session || null).lean()
};

function checkVersion(doc, version) {
  if (version !== (doc.__v ?? 0)) fail(409, 'This record changed. Refresh it before retrying.');
}

async function createRecord(Model, data, context, defaults, requireKey = false) {
  const input = modelFields(Model, data);
  const scope = `${Model.modelName}:create`;
  return runMutation(scope, input, context, async session => {
    const [created] = await Model.create([{ ...input, ...defaults() }], { session });
    return created.toObject();
  }, { ...replayDocument(Model), requireKey });
}

async function updateRecord(Model, id, data) {
  const updates = modelFields(Model, data, ['id']);
  const filter = toIdQuery(id);
  if (data.__v !== undefined) {
    if (!Number.isSafeInteger(data.__v) || data.__v < 0) fail(400, 'Invalid record version.');
    filter.$and = [{ $or: data.__v === 0 ? [{ __v: 0 }, { __v: { $exists: false } }] : [{ __v: data.__v }] }];
  }
  const result = await Model.findOneAndUpdate(filter, { $set: updates, $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true }).lean();
  if (!result) fail(data.__v === undefined ? 404 : 409, 'Record changed or was removed. Refresh before retrying.');
  return result;
}

function partnerFields(data) {
  const updated = { ...data };
  for (const field of ['purchases', 'returns', 'payments']) {
    if (!Object.hasOwn(updated, field)) continue;
    if (!Array.isArray(updated[field])) fail(400, `Invalid ${field} list.`);
    const model = { schema: LocalPartner.schema.path(field).schema };
    const entries = updated[field].map(item => modelFields(model, item));
    if (new Set(entries.map(item => item.id)).size !== entries.length) fail(400, `Duplicate ${field} identifier.`);
    updated[field] = entries;
  }
  return updated;
}

const LOCAL_CONFIG_DEFAULTS = {
      activeMonth: "2026-10",
      allMonths: ["2026-10"],
      company: {
        name: "ANUJAYA ENTERPRISES",
        regNo: "PV/WP/78412",
        taglineEn: "INDUSTRIAL SEWING MACHINERY FLEET, AUTOMATION & MAINTENANCE",
        taglineSi: "කාර්මික මහන මැෂින් කුලියට දීම, නඩත්තුව සහ අලෙවිය",
        addressEn: "200/2B/1, Pahala Kosgama, Kosgama, Sri Lanka",
        addressSi: "200/2බී/1, පහළ කොස්ගම, කොස්ගම, ශ්‍රී ලංකාව",
        hotline: "077 412 7702",
        email: "anujayaenterprises.info@gmail.com"
      },
      bank: {
        bankNameEn: "Bank Of Ceylon",
        accountName: "Anujaya Enterprises",
        accountNo: "94459826",
        branchEn: "Ruwanwella Branch"
      },
      alertSettings: {
        enabled: true,
        dueDayOfMonth: 5,
        senderEmail: "anujayaenterprises.info@gmail.com",
        adminNotificationEmail: "anujayaenterprises.info@gmail.com",
        cronHour: 8
      }
    };

const store = {

  // ═══════════════ GLOBAL MACHINES ═══════════════
  async getGlobalMachines(session) {
    return GlobalMachine.find().sort({ id: 1 }).session(session || null).lean();
  },

  async getGlobalInventory() {
    return transaction(async session => ({
      machines: await this.getGlobalMachines(session),
      sales: await this.getGlobalSales(session)
    }));
  },

  async addGlobalMachine(data, context) {
    const input = globalMachineFields(data, true);
    return runMutation('global-machine:create', input, context, async (session, audit) => {
      const id = input.id || `M-${randomUUID()}`;
      const [machine] = await GlobalMachine.create([{ ...input, id }], { session });
      await audit('global.machine-created', { machineId: id, before: 0, delta: machine.initialStock, after: machine.initialStock });
      return machine.toObject();
    }, replayDocument(GlobalMachine));
  },

  async updateGlobalMachine(id, data, context) {
    const updates = globalMachineFields(data, false);
    return runMutation(`global-machine:update:${id}`, data, context, async (session, audit) => {
      const machine = await GlobalMachine.findOne(toIdQuery(id)).session(session).lean();
      if (!machine) fail(404, 'Machine not found.');
      const before = grossStock(machine);
      const after = updates.initialStock ?? before;
      if (before !== after) {
        if (data.updatedAt && new Date(data.updatedAt).getTime() !== machine.updatedAt?.getTime()) {
          fail(409, 'Inventory changed since this form was opened. Reload the machine before editing stock.');
        }
        if (after < await activeSold(machine.id, session)) fail(409, 'Gross stock cannot be below confirmed sales.');
        await audit('global.stock-adjusted', { machineId: machine.id, before, delta: after - before, after });
      }
      return GlobalMachine.findByIdAndUpdate(machine._id, { $set: updates }, { returnDocument: 'after', runValidators: true, session }).lean();
    }, replayDocument(GlobalMachine));
  },

  async deleteGlobalMachine(id, context) {
    return runMutation(`global-machine:delete:${id}`, {}, context, async (session, audit) => {
      const machine = await GlobalMachine.findOne(toIdQuery(id)).session(session).lean();
      if (!machine) return true;
      if (await GlobalSale.exists({ machineId: machine.id }).session(session) ||
          await ChinaShipment.exists({ 'goodsReceipts.itemsReceived.globalMachineId': machine.id }).session(session)) {
        fail(409, 'This SKU has recorded sales or goods receipts.');
      }
      await GlobalMachine.deleteOne({ _id: machine._id }, { session });
      const before = grossStock(machine);
      await audit('global.machine-removed', { machineId: machine.id, before, delta: -before, after: 0 });
      return true;
    });
  },

  async getGlobalClients() {
    return await GlobalClient.find().sort({ code: 1 }).lean();
  },

  async addGlobalClient(data, context) {
    const id = data.id;
    return createRecord(GlobalClient, data, context, () => ({
      id: id || `gc_${randomUUID()}`,
      code: data.code || `GC-${randomUUID().slice(0, 8)}`
    }));
  },

  async updateGlobalClient(id, data) {
    return updateRecord(GlobalClient, id, data);
  },

  async deleteGlobalClient(id) {
    await GlobalClient.findOneAndDelete(toIdQuery(id)); return true;
  },

  // ═══════════════ GLOBAL SALES ═══════════════
  async getGlobalSales(session) {
    return GlobalSale.find().sort({ createdAt: -1 }).session(session || null).lean();
  },

  async addGlobalSale(sale, context, request = sale) {
    const input = saleFields(sale, true);
    return runMutation('global-sale:create', request, context, async (session, audit) => {
      const id = input.id || `INV-${randomUUID()}`;
      const next = { ...input, id };
      const changes = await checkSaleMovement(null, next, session);
      const [created] = await GlobalSale.create([next], { session });
      for (const change of changes) await audit('global.sale-created', { ...change, saleId: id });
      return created.toObject();
    }, { ...replayDocument(GlobalSale), requireKey: true });
  },

  async updateGlobalSale(id, data, context) {
    const updates = saleFields(data, false);
    return runMutation(`global-sale:update:${id}`, data, context, async (session, audit) => {
      const previous = await GlobalSale.findOne(toIdQuery(id)).session(session).lean();
      if (!previous) fail(404, 'Sale not found.');
      if (previous.sourceOrderId) fail(409, 'Manage this sale through its customer order.');
      if (data.__v !== undefined) checkVersion(previous, data.__v);
      const next = { ...previous, ...updates };
      const changes = await checkSaleMovement(previous, next, session);
      const event = next.cancelled === previous.cancelled
        ? 'global.sale-edited' : next.cancelled ? 'global.sale-cancelled' : 'global.sale-restored';
      const updated = await GlobalSale.findByIdAndUpdate(previous._id,
        { $set: updates, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session }).lean();
      for (const change of changes) await audit(event, { ...change, saleId: previous.id });
      return updated;
    }, replayDocument(GlobalSale));
  },

  async deleteGlobalSale(id) {
    return transaction(async session => {
      const sale = await GlobalSale.findOne(toIdQuery(id)).session(session).lean();
      if (!sale) return true;
      if (sale.sourceOrderId) fail(409, 'Manage this sale through its customer order.');
      if (!sale.cancelled) fail(409, 'Cancel the sale before deleting it.');
      await GlobalSale.deleteOne({ _id: sale._id }, { session });
      return true;
    });
  },

  // ═══════════════ GLOBAL DISBURSEMENTS ═══════════════
  async getGlobalDisbursements() {
    return await GlobalDisbursement.find().sort({ createdAt: -1 }).lean();
  },

  async addGlobalDisbursement(disb, context) {
    const id = disb.id;
    return createRecord(GlobalDisbursement, disb, context, () => ({
      id: id || `DIS-${randomUUID()}`
    }), true);
  },

  async updateGlobalDisbursement(id, data) {
    return updateRecord(GlobalDisbursement, id, data);
  },

  async deleteGlobalDisbursement(id) {
    await GlobalDisbursement.findOneAndDelete(toIdQuery(id)); return true;
  },

  // ═══════════════ GLOBAL CONFIG ═══════════════
  async getGlobalConfig(session) {
    return (await GlobalConfig.findOne().session(session || null).lean()) ?? { usdRate: 330, lang: 'en' };
  },

  async updateGlobalConfig(data, session) {
    const updates = modelFields(GlobalConfig, data, ['key']);
    if ('usdRate' in updates) updates.usdRate = numeric(updates.usdRate, 'USD rate', { min: 0.01 });
    const current = await GlobalConfig.findOne().session(session || null).lean();
    const filter = current ? { _id: current._id } : { key: 'global_config' };
    return GlobalConfig.findOneAndUpdate(filter, { $set: updates },
      { returnDocument: 'after', upsert: !current, runValidators: true, session }).lean();
  },

  // ═══════════════ LOCAL MACHINES ═══════════════
  async getLocalMachines(trace) {
    return readInventorySnapshot(async (session, options) => {
      const { machines, customers } = await loadYardSnapshot(session, trace, options);
      trace?.stage('inventory.allocations');
      const { counts } = allocations(customers, machines, { indexMachines: true });
      return machines.map(machine => {
        const onRentCount = counts.get(machine.id) || 0;
        return { ...machine, onRentCount, availableInYard: Math.max(0, (machine.totalYardStock ?? 0) - onRentCount) };
      });
    }, trace);
  },

  async addLocalMachine(data, context) {
    const input = modelFields(LocalMachine, data);
    input.totalYardStock = numeric(input.totalYardStock ?? 1, 'Yard stock', { integer: true });
    return runMutation('local-machine:create', input, context, async (session, audit) => {
      await lockLocalInventory(session);
      const [machine] = await LocalMachine.create([{
        ...input, id: input.id || `LYM-${randomUUID()}`,
        machineCode: input.machineCode || `YRD-${randomUUID()}`
      }], { session });
      await audit('local.machine-created', { machineId: machine.id, before: 0, delta: machine.totalYardStock, after: machine.totalYardStock });
      return machine.toObject();
    }, replayDocument(LocalMachine));
  },

  async updateLocalMachine(id, data, context) {
    const updates = modelFields(LocalMachine, data, ['id']);
    if ('totalYardStock' in updates) updates.totalYardStock = numeric(updates.totalYardStock, 'Yard stock', { integer: true });
    return runMutation(`local-machine:update:${id}`, data, context, async (session, audit) => {
      const trace = context?.trace;
      trace?.stage('inventory.lock');
      await lockLocalInventory(session);
      trace?.stage('machine.lookup');
      const machine = await LocalMachine.findOne(toIdQuery(id)).session(session).lean();
      if (!machine) fail(404, 'Yard machine not found.');
      if (data.__v !== undefined) checkVersion(machine, data.__v);
      const { machines, customers } = await loadYardAllocations(session, trace);
      const { counts } = allocations(customers, machines, { indexMachines: true });
      const before = machine.totalYardStock ?? 0;
      const after = updates.totalYardStock ?? before;
      const active = counts.get(machine.id) || 0;
      if (after !== before && after < active) fail(409, 'Yard stock cannot be below active rentals.');
      const proposed = machines.map(item => item.id === machine.id ? { ...item, ...updates } : item);
      const afterCounts = allocations(customers, proposed, { indexMachines: true }).counts;
      if (machines.some(item => afterCounts.get(item.id) !== counts.get(item.id))) {
        fail(409, 'This change would alter the inventory linkage of active legacy rentals.');
      }
      if (after !== before) await audit('local.stock-adjusted', { machineId: machine.id, before, delta: after - before, after });
      trace?.stage('machine.update');
      return LocalMachine.findByIdAndUpdate(machine._id, { $set: updates, $inc: { __v: 1 } },
        { returnDocument: 'after', runValidators: true, session }).lean();
    }, replayDocument(LocalMachine));
  },

  async deleteLocalMachine(id, context) {
    return runMutation(`local-machine:delete:${id}`, {}, context, async (session, audit) => {
      const trace = context?.trace;
      trace?.stage('inventory.lock');
      await lockLocalInventory(session);
      trace?.stage('machine.lookup');
      const machine = await LocalMachine.findOne(toIdQuery(id)).session(session).lean();
      if (!machine) return true;
      const { machines, customers } = await loadYardAllocations(session, trace);
      const active = allocations(customers, machines, { indexMachines: true }).counts.get(machine.id);
      trace?.stage('machine.historicalReferences');
      if (active || await LocalCustomer.exists({ 'rentals.yardMachineId': machine.id }).session(session)) {
        fail(409, 'Yard machine is linked to customer rentals.');
      }
      await LocalMachine.deleteOne({ _id: machine._id }, { session });
      const before = machine.totalYardStock ?? 0;
      await audit('local.machine-removed', { machineId: machine.id, before, delta: -before, after: 0 });
      return true;
    });
  },

  async getLocalCustomers(options, trace, { full = true } = {}) {
    const session = await LocalCustomer.startSession({ snapshot: true });
    let cursor;
    try {
      cursor = LocalCustomer.collection.find({}, {
        maxTimeMS: 40000, signal: options?.signal || AbortSignal.timeout(45000),
        ...options, sort: { createdAt: 1, _id: 1 },
        ...(!full && { projection: customerProjection }),
        readPreference: 'primary', session, batchSize: 1000
      });
      const first = trace
        ? await trace.measure('customers.firstDocument', () => cursor.next())
        : await cursor.next();
      if (first === null) return [];
      const remaining = trace
        ? await trace.measure('customers.remainingDocuments', () => cursor.toArray())
        : await cursor.toArray();
      const customers = [first, ...remaining];
      if (trace) {
        trace.counts.customers = customers.length;
        trace.counts.rentals = customers.reduce((count, customer) =>
          count + (Array.isArray(customer.rentals) ? customer.rentals.length : 0), 0);
      }
      return customers;
    } finally {
      try {
        await cursor?.close();
      } finally {
        await session.endSession();
      }
    }
  },

  async getLocalCustomer(id, options) {
    const query = LocalCustomer.findOne(toIdQuery(id)).lean();
    if (options) query.setOptions(options);
    const customer = await query;
    if (!customer) fail(404, 'Customer not found.');
    return customer;
  },

  async getAlertCustomers(options) {
    return LocalCustomer.aggregate([
      { $sort: { createdAt: 1 } },
      { $project: {
        id: 1, code: 1, name: 1, isArchived: 1, baseOpeningBalance: 1, billingCycleDay: 1,
        rentals: { $cond: [
          { $isArray: '$rentals' },
          { $map: { input: '$rentals', as: 'rental', in: { $cond: [
            { $eq: [{ $type: '$$rental' }, 'object'] },
            {
              status: '$$rental.status', rentRate: '$$rental.rentRate', startDate: '$$rental.startDate',
              returnDate: '$$rental.returnDate', returnDetails: { returnDate: '$$rental.returnDetails.returnDate' },
              isProratedFirstMonth: '$$rental.isProratedFirstMonth'
            },
            '$$rental'
          ] } } },
          '$rentals'
        ] }
      } }
    ]).option(options || {});
  },

  async addLocalCustomer(data, context) {
    const input = modelFields(LocalCustomer, data);
    return runMutation('local-customer:create', input, context, async (session, audit) => {
      const trace = context?.trace;
      trace?.stage('inventory.lock');
      await lockLocalInventory(session);
      const id = input.id || `c_${randomUUID()}`;
      trace?.stage('customer.count');
      const code = input.code || `CUST-${String(await LocalCustomer.countDocuments().hint('_id_').session(session) + 1).padStart(3, '0')}`;
      const provided = input.rentals ?? [];
      if (!Array.isArray(provided)) fail(400, 'Expected a rental list.');
      let rentals = [];
      let before;
      let machines;
      if (provided.length) {
        const yard = await loadYardAllocations(session, trace);
        machines = yard.machines;
        rentals = prepareRentals(provided, [], machines);
        before = allocations(yard.customers, machines, { indexMachines: true });
        const after = allocations([...yard.customers, { id, rentals }], machines, { indexMachines: true });
        validateAllocations(before, after, machines);
      }
      trace?.stage('customer.create');
      const [customer] = await LocalCustomer.create([{ ...input, id, code, rentals }], { session });
      if (rentals.length) await auditAllocationChanges(before, machines, id, [], rentals, audit);
      return customer.toObject();
    }, replayCustomer);
  },

  async updateLocalCustomer(id, data, context) {
    const updates = modelFields(LocalCustomer, data, ['id']);
    return runMutation(`local-customer:update:${id}`, data, context, async (session, audit) => {
      const trace = context?.trace;
      if ('rentals' in updates) {
        trace?.stage('inventory.lock');
        await lockLocalInventory(session);
      }
      trace?.stage('customer.lookup');
      const customer = await LocalCustomer.findOne(toIdQuery(id))
        .select('id __v' + ('rentals' in updates ? ' rentals' : '')).session(session).lean();
      if (!customer) fail(404, 'Customer not found.');
      const next = { ...updates };
      if ('rentals' in updates) {
        checkVersion(customer, data.__v);
        const { customers, machines } = await loadYardAllocations(session, trace);
        next.rentals = prepareRentals(updates.rentals, customer.rentals || [], machines);
        const before = allocations(customers, machines, { indexMachines: true });
        const proposed = [...customers.filter(item => item.id !== customer.id),
          { id: customer.id, rentals: next.rentals }];
        const after = allocations(proposed, machines, { indexMachines: true });
        validateAllocations(before, after, machines);
        await auditAllocationChanges(before, machines, customer.id, customer.rentals || [], next.rentals, audit);
      } else if (data.__v !== undefined) {
        checkVersion(customer, data.__v);
      }
      trace?.stage('customer.update');
      return LocalCustomer.findByIdAndUpdate(customer._id, { $set: next, $inc: { __v: 1 } },
        { returnDocument: 'after', runValidators: true, session }).select(customerProjection).lean();
    }, replayCustomer);
  },

  async deleteLocalCustomer(id, context) {
    return runMutation(`local-customer:delete:${id}`, {}, context, async session => {
      context?.trace?.stage('inventory.lock');
      await lockLocalInventory(session);
      context?.trace?.stage('customer.lookup');
      const customer = await LocalCustomer.findOne(toIdQuery(id)).select('id rentals.status').session(session).lean();
      if (!customer) return true;
      if (customer.rentals?.some(rental => rental.status === 'Active') ||
          await LocalPayment.exists({ customerId: customer.id }).session(session)) {
        fail(409, 'Customer has active rentals or recorded payments.');
      }
      context?.trace?.stage('customer.delete');
      await LocalCustomer.deleteOne({ _id: customer._id }, { session });
      return true;
    });
  },

  async getLocalPayments(options, fields) {
    const query = LocalPayment.find().sort({ createdAt: -1 }).lean();
    if (fields) query.select(fields);
    return options ? query.setOptions(options) : query;
  },

  async addLocalPayment(pay, context) {
    const id = pay.id;
    return createRecord(LocalPayment, pay, context, () => ({
      id: id || `pay_${randomUUID()}`
    }), true);
  },

  async updateLocalPayment(id, data) {
    return updateRecord(LocalPayment, id, data);
  },

  async deleteLocalPayment(id) {
    await LocalPayment.findOneAndDelete(toIdQuery(id)); return true;
  },

  // ═══════════════ LOCAL PARTNERS ═══════════════
  async getLocalPartners() {
    return await LocalPartner.find().sort({ createdAt: 1 }).lean();
  },

  async addLocalPartner(partner, context) {
    const id = partner.id;
    return createRecord(LocalPartner, partnerFields(partner), context, () => ({
      id: id || `part_${randomUUID()}`,
      code: partner.code || `PTR-${randomUUID().slice(0, 8)}`
    }));
  },

  async updateLocalPartner(id, data) {
    if (['purchases', 'returns', 'payments'].some(key => Object.hasOwn(data, key)) && data.__v === undefined) {
      fail(409, 'Refresh the partner before updating its ledger.');
    }
    return updateRecord(LocalPartner, id, partnerFields(data));
  },

  async deleteLocalPartner(id) {
    await LocalPartner.findOneAndDelete(toIdQuery(id)); return true;
  },

  // ═══════════════ LOCAL EXPENSES ═══════════════
  async getLocalExpenses() {
    return await LocalExpense.find().sort({ createdAt: -1 }).lean();
  },

  async addLocalExpense(exp, context) {
    const id = exp.id;
    return createRecord(LocalExpense, exp, context, () => ({
      id: id || `e_${randomUUID()}`
    }), true);
  },

  async updateLocalExpense(id, data) {
    return updateRecord(LocalExpense, id, data);
  },

  async deleteLocalExpense(id) {
    await LocalExpense.findOneAndDelete(toIdQuery(id)); return true;
  },

  // ═══════════════ LOCAL CONFIG ═══════════════
  async getLocalConfig(session, options) {
    const query = LocalConfig.findOne().session(session || null).lean();
    if (options) query.setOptions(options);
    return (await query) ?? LOCAL_CONFIG_DEFAULTS;
  },

  async updateLocalConfig(data, session) {
    const updates = cleanFields(data, ['activeMonth', 'allMonths', 'company', 'bank', 'alertSettings']);
    const fields = {};
    const months = updates.allMonths;
    delete updates.allMonths;
    if (months !== undefined && (!Array.isArray(months) || !months.every(month => typeof month === 'string' && month.trim()))) {
      fail(400, 'Billing months must be non-empty strings.');
    }
    for (const [key, value] of Object.entries(updates)) {
      if (['company', 'bank', 'alertSettings'].includes(key)) {
        const paths = Object.keys(LocalConfig.schema.paths).filter(path => path.startsWith(key + '.'));
        for (const [field, part] of Object.entries(cleanFields(value, paths.map(path => path.split('.')[1])))) {
          const path = `${key}.${field}`;
          fields[path] = LocalConfig.schema.path(path).instance === 'Number'
            ? numeric(part, field, { integer: true }) : part;
        }
      } else {
        fields[key] = value;
      }
    }
    const current = await LocalConfig.findOne().session(session || null).lean();
    const filter = current ? { _id: current._id } : { key: 'local_config' };
    const write = { $set: fields };
    if (months?.length) write.$addToSet = { allMonths: { $each: months } };
    return LocalConfig.findOneAndUpdate(filter, write,
      { returnDocument: 'after', upsert: !current, runValidators: true, session }).lean();
  },

  // ═══════════════ ALERT LOGS ═══════════════
  async getIntegrityEvents(limit = 100) {
    return getAuditEvents(limit);
  },

  async getAlertLogs(limit = 50) {
    return await AlertLog.find().sort({ sentAt: -1 }).limit(limit).lean();
  },

  async addAlertLog(log) {
    return (await AlertLog.create(log)).toObject();
  },

  async getMachineOwnershipRules(session) {
    const extractRules = (shipments = []) => {
      const rules = [];
      for (const s of shipments) {
        if (s.settlementMode !== 'item_ownership') continue;
        for (const item of (s.items || [])) {
          const targetId = item.globalMachineId || item.sku || item.sourceSku;
          if (!targetId) continue;
          rules.push({
            globalMachineId: targetId,
            sourceSku: item.sourceSku || item.sku || '',
            ownershipCategory: item.ownershipCategory || 'SHARED',
            anujayaProfitShare: item.ownershipCategory === 'GLOBAL_EXCLUSIVE' ? 0 : (item.anujayaProfitShare ?? 0.5),
            globalProfitShare: item.ownershipCategory === 'GLOBAL_EXCLUSIVE' ? 1 : (item.globalProfitShare ?? 0.5),
            sourceShipmentId: s.id,
            sourceShipmentItemId: item.id
          });
        }
      }
      return rules;
    };

    const list = await ChinaShipment.find({ settlementMode: 'item_ownership' })
      .select('id shipmentNo settlementMode items')
      .session(session || null)
      .lean();
    return extractRules(list);
  },

  // ═══════════════ CHINA IMPORT SHIPMENTS ═══════════════
  async getChinaShipments() {
    return (await ChinaShipment.find().sort({ createdAt: -1 }).lean()).map(withSummary);
  },

  async getChinaShipment(id) {
    const shipment = await ChinaShipment.findOne(toIdQuery(id)).lean() ??
      await ChinaShipment.findOne({ shipmentNo: id }).lean();
    return withSummary(shipment);
  },

  async addChinaShipment(data, context) {
    const input = modelFields(ChinaShipment, data, [
      'goodsReceipts', 'auditLogs', 'importMetadata', 'historicalReviewFlags',
      'reportedSettlementSnapshot', 'historicalSourceWorkbook', 'isHistorical'
    ]);
    for (const field of ['partnerReceipts', 'supplierPayments', 'intermediaryAdvances', 'customsExpenses']) {
      if (input[field] !== undefined && (!Array.isArray(input[field]) || input[field].length)) {
        fail(400, 'Use the dedicated financial ledger routes after creating the shipment.');
      }
    }
    if (!Array.isArray(input.items) || !input.items.length) fail(400, 'Shipment items are required.');
    const ids = new Set();
    const itemModel = { schema: ChinaShipment.schema.path('items').schema };
    input.items = input.items.map(raw => {
      const item = modelFields(itemModel, raw, ['mappingStatus', 'conflictDetails', 'sourceWorksheet', 'sourceRow']);
      if (!item.id || ids.has(item.id)) fail(400, 'Shipment items need distinct IDs.');
      ids.add(item.id);
      item.qtyOrdered = numeric(item.qtyOrdered, 'Ordered quantity', { min: 1, integer: true });
      item.qtyShipped = numeric(item.qtyShipped ?? 0, 'Shipped quantity', { integer: true });
      if (item.qtyShipped > item.qtyOrdered || (item.qtyReceived ?? 0) !== 0 ||
          (item.stockIntakeStatus && item.stockIntakeStatus !== 'pending')) {
        fail(400, 'Invalid initial shipment quantities or intake status.');
      }
      return { ...item, qtyReceived: 0, stockIntakeStatus: 'pending' };
    });
    const created = await runMutation('china-shipment:create', input, context, async session => {
      const [shipment] = await ChinaShipment.create([{
        ...input, status: input.status || 'draft', id: input.id || `CS-${randomUUID()}`
      }], { session });
      if (['received', 'closed'].includes(shipment.status)) fail(400, 'Record physical intake before closing a shipment.');
      return shipment.toObject();
    }, replayDocument(ChinaShipment));
    return withSummary(created);
  },

  async updateChinaShipment(id, data, version, session) {
    const filter = toIdQuery(id);
    if (version !== undefined) {
      filter.$and = [{ $or: version === 0 ? [{ __v: 0 }, { __v: { $exists: false } }] : [{ __v: version }] }];
    }
    const updated = await ChinaShipment.findOneAndUpdate(filter,
      { $set: data, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session }).lean();
    if (!updated) fail(version === undefined ? 404 : 409, 'Shipment changed or was removed. Refresh it before retrying.');
    return withSummary(updated);
  },

  async deleteChinaShipment(id) {
    return transaction(async session => {
      const shipment = await ChinaShipment.findOne(toIdQuery(id)).session(session).lean();
      if (!shipment) return { success: true, id };
      const ledgers = ['goodsReceipts', 'partnerReceipts', 'supplierPayments', 'intermediaryAdvances', 'customsExpenses'];
      if (ledgers.some(key => shipment[key]?.length) || shipment.items?.some(item => item.qtyReceived > 0) ||
          shipment.isHistorical || shipment.importMetadata?.workbookChecksum) {
        fail(409, 'Shipments with receipt, financial or historical records cannot be deleted.');
      }
      await ChinaShipment.deleteOne({ _id: shipment._id }, { session });
      return { success: true, id };
    });
  },

  receiveChinaShipmentStock

};

module.exports = store;
