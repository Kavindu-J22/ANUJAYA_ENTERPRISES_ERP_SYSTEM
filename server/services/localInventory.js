const LocalMachine = require('../models/LocalMachine');
const LocalCustomer = require('../models/LocalCustomer');
const { fail, modelFields } = require('./integrity');

const normalize = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

class LocalInventoryRecordError extends Error {
  name = 'LocalInventoryRecordError';
}

function resolveYardMachine(rental, machines, index) {
  if (rental.isPartnerMachine || rental.partnerId || rental.inventorySource === 'EXTERNAL') return null;
  if (rental.yardMachineId) {
    return (index ? index.ids.get(rental.yardMachineId)
      : machines.find(machine => machine.id === rental.yardMachineId)) ?? null;
  }

  const code = normalize(rental.machineCode);
  const model = normalize(rental.model);
  if (index) return (code ? index.codes.get(code) : index.models.get(model)) ?? null;
  const candidates = machines.filter(machine => code
    ? normalize(machine.machineCode) === code
    : model && [normalize(machine.model), normalize(`${machine.brand} ${machine.model}`)].includes(model));
  return candidates.length === 1 ? candidates[0] : null;
}

function indexYardMachines(machines) {
  const ids = new Map();
  const codes = new Map();
  const models = new Map();
  // Legacy keys only resolve when exactly one machine matches.
  const addUnique = (map, key, machine) => {
    if (key) map.set(key, map.has(key) ? null : machine);
  };
  for (const machine of machines) {
    if (!ids.has(machine.id)) ids.set(machine.id, machine);
    addUnique(codes, normalize(machine.machineCode), machine);
    const model = normalize(machine.model);
    const brandedModel = normalize(`${machine.brand} ${machine.model}`);
    addUnique(models, model, machine);
    if (brandedModel !== model) addUnique(models, brandedModel, machine);
  }
  return { ids, codes, models };
}

function allocations(customers, machines, { indexMachines = false } = {}) {
  const index = indexMachines ? indexYardMachines(machines) : undefined;
  const counts = new Map();
  const serials = new Map();
  for (const customer of customers) {
    const rentals = customer.rentals || [];
    if (typeof rentals[Symbol.iterator] !== 'function') {
      throw new LocalInventoryRecordError('Invalid stored rental list.');
    }
    for (const rental of rentals) {
      if (rental == null) throw new LocalInventoryRecordError('Invalid stored rental.');
      if (rental.status !== 'Active') continue;
      const machine = resolveYardMachine(rental, machines, index);
      if (machine) counts.set(machine.id, (counts.get(machine.id) || 0) + 1);
      const serial = normalize(rental.serialNumber);
      // Imported inventory sometimes uses a placeholder instead of a physical serial.
      if (serial && !['n/a', 'na', 'yard batch', '-'].includes(serial)) {
        serials.set(serial, (serials.get(serial) || 0) + 1);
      }
    }
  }
  return { counts, serials };
}

function findYardMachines(session) {
  return LocalMachine.find().sort({ id: 1 }).session(session || null).lean();
}

async function loadYard(session, trace) {
  trace?.stage('LocalMachine.find');
  const machines = await findYardMachines(session);
  trace?.stage('LocalCustomer.find');
  const customers = await LocalCustomer.find().select('id rentals').session(session || null).lean();
  return { machines, customers };
}

function yardAllocationCustomers(session) {
  const nullRental = { $in: [{ $type: '$$rental' }, ['null', 'undefined']] };
  const allocationFields = Object.fromEntries([
    'status', 'yardMachineId', 'machineCode', 'model', 'inventorySource',
    'isPartnerMachine', 'partnerId', 'serialNumber'
  ].map(field => [field, `$$rental.${field}`]));
  return LocalCustomer.aggregate([
    { $project: {
      _id: 0,
      id: 1,
      rentals: { $cond: [
        { $isArray: '$rentals' },
        { $map: {
          input: { $filter: {
            input: '$rentals',
            as: 'rental',
            cond: { $or: [{ $eq: ['$$rental.status', 'Active'] }, nullRental] }
          } },
          as: 'rental',
          in: { $cond: [nullRental, null, allocationFields] }
        } },
        // Preserve malformed lists so allocations() still reports them.
        '$rentals'
      ] }
    } },
    { $match: { rentals: { $exists: true, $ne: [] } } }
  ]).collation({ locale: 'simple' }).session(session || null);
}

async function loadYardSnapshot(session, trace, options) {
  trace?.stage('LocalMachine.find');
  const machines = await findYardMachines(session).read('primary').setOptions(options);
  trace?.stage('LocalCustomer.aggregate');
  const customers = await yardAllocationCustomers(session).read('primary').option(options);
  return { machines, customers };
}

async function loadYardAllocations(session, trace) {
  trace?.stage('LocalMachine.find');
  const machines = await findYardMachines(session);
  trace?.stage('LocalCustomer.aggregate');
  const customers = await yardAllocationCustomers(session).option({ batchSize: 1000 });
  trace?.stage('inventory.allocations');
  return { machines, customers };
}

function validateAllocations(before, after, machines) {
  for (const machine of machines) {
    const previous = before.counts.get(machine.id) || 0;
    const active = after.counts.get(machine.id) || 0;
    if (active > previous && active > machine.totalYardStock) {
      fail(409, `Insufficient yard stock for ${machine.machineCode}.`);
    }
  }
  for (const [serial, active] of after.serials) {
    if (active > 1 && active > (before.serials.get(serial) || 0)) {
      fail(409, 'This physical serial number is already assigned to an active rental.');
    }
  }
}

function prepareRentals(rentals, previous, machines) {
  if (!Array.isArray(rentals)) fail(400, 'Expected a rental list.');
  const ids = new Set();
  const rentalModel = { schema: LocalCustomer.schema.path('rentals').schema };
  return rentals.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, 'Invalid rental.');
    const original = previous.find(rental => rental.machineId === raw.machineId);
    if (!raw.machineId || typeof raw.machineId !== 'string' || ids.has(raw.machineId)) {
      fail(400, 'Rentals require distinct identifiers.');
    }
    ids.add(raw.machineId);
    // Retain existing legacy metadata. Restrict new or changed fields to the rental schema.
    const changed = Object.fromEntries(Object.entries(raw).filter(([field, value]) =>
      JSON.stringify(value) !== JSON.stringify(original?.[field])));
    const next = { ...original, ...modelFields(rentalModel, changed) };
    if (original?.returnDetails && next.returnDetails && typeof next.returnDetails === 'object') {
      next.returnDetails = { ...original.returnDetails, ...next.returnDetails };
    }
    if (next.isPartnerMachine && (!next.partnerId || next.yardMachineId)) fail(400, 'Invalid partner rental linkage.');
    if (next.inventorySource && !['YARD', 'EXTERNAL'].includes(next.inventorySource)) fail(400, 'Invalid rental inventory source.');
    if (next.inventorySource === 'EXTERNAL' && next.yardMachineId) fail(400, 'External rentals cannot consume yard stock.');
    if (!original && next.inventorySource === 'YARD' && !next.yardMachineId) fail(400, 'Select a yard machine.');
    if (next.yardMachineId && !resolveYardMachine(next, machines)) fail(400, 'Yard machine does not exist.');
    if (!original && next.yardMachineId && !normalize(next.serialNumber)) fail(400, 'Enter a physical serial number.');
    if (!original && !next.status) next.status = 'Active';
    if (!original && !next.yardMachineId && !next.isPartnerMachine && !next.partnerId && !next.inventorySource) {
      const machine = resolveYardMachine(next, machines);
      if (machine) {
        next.yardMachineId = machine.id;
        next.inventorySource = 'YARD';
        if (!normalize(next.serialNumber)) fail(400, 'Enter a physical serial number.');
      }
    }
    if (original?.status === 'Returned' && next.status === 'Returned') {
      next.returnDetails = original.returnDetails;
      next.returnDate = original.returnDate;
    }
    return next;
  });
}

async function auditAllocationChanges(before, machines, customerId, previous, next, audit) {
  const active = new Map(before.counts);
  for (const rental of [...next, ...previous.filter(old => !next.some(item => item.machineId === old.machineId))]) {
    const old = previous.find(item => item.machineId === rental.machineId);
    const current = next.find(item => item.machineId === rental.machineId);
    const oldMachine = old?.status === 'Active' && resolveYardMachine(old, machines);
    const newMachine = current?.status === 'Active' && resolveYardMachine(current, machines);
    if (oldMachine?.id === newMachine?.id) continue;
    const event = !old ? 'local.rental-assigned' : !current ? 'local.rental-removed' :
      current.status === 'Returned' ? 'local.rental-returned' :
        old.status === 'Returned' ? 'local.return-rolled-back' : 'local.rental-reassigned';
    for (const [machine, delta] of [[oldMachine, 1], [newMachine, -1]]) {
      if (!machine) continue;
      const prior = active.get(machine.id) || 0;
      const availableBefore = machine.totalYardStock - prior;
      active.set(machine.id, prior - delta);
      await audit(event, {
        machineId: machine.id, customerId, rentalId: rental.machineId, delta,
        before: availableBefore, after: availableBefore + delta
      });
    }
  }
}

module.exports = { resolveYardMachine, allocations, loadYard, loadYardSnapshot, loadYardAllocations, yardAllocationCustomers,
  validateAllocations, prepareRentals, auditAllocationChanges };
