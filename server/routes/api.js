const express = require('express');
const router = express.Router();
const store = require('../data/store');
const { getDbStatus, isMongoConnected, databaseUnavailable } = require('../config/db');
const { beginRequest, respondError, sendRentalRead } = require('../services/requestDiagnostics');
const { randomUUID } = require('node:crypto');
const { fail, numeric, modelFields, cleanFields, runMutation, transaction, lockChinaCosts } = require('../services/integrity');
const chinaExpenses = require('../services/chinaOperationalExpenses');
const ChinaShipment = require('../models/ChinaShipment');
const { verifyChinaItemSku, withSummary } = require('../services/chinaInventory');

function mutationContext(req) {
  return { actor: req.user.sub || req.user.role, key: req.get('Idempotency-Key'), trace: req.res.locals.diagnostics };
}

function updateBody(req) {
  const body = { ...req.body };
  if (body.id === req.params.id) delete body.id;
  return body;
}

router.use(beginRequest);
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (['/system/status', '/system/health', '/system/readiness', '/auth/logout'].includes(req.path) || isMongoConnected()) return next();
  return respondError(res, databaseUnavailable());
});
const {
  getLocalRentalLedger,
  getAlertsOverview,
  triggerAlertEmailForCustomer,
  triggerBatchAlerts
} = require('../services/alertService');
const {
  authenticateAdmin,
  authenticatePartner,
  changeAdminPassword,
  requireAuth,
  requireAdmin,
  loginRateLimiter,
  passwordChangeRateLimiter
} = require('../services/authService');

require('./chinaOperations')(router, respondError, mutationContext);
const spareParts = require('./spareParts');
router.use('/spare-parts', spareParts.routes(respondError, mutationContext));

// ================= AUTHENTICATION =================
router.post('/auth/login', loginRateLimiter, async (req, res) => {
  try {
    const { path: portalPath, role, password, pin } = req.body || {};
    const normalizedPath = portalPath === 'local' ? 'local' : 'global';

    if (role === 'PARTNER') {
      const partnerCredential = typeof pin === 'string' ? pin : password;
      const result = await authenticatePartner(partnerCredential, normalizedPath);
      if (!result.ok) {
        if (result.status === 401 && req.recordRateLimitAttempt) req.recordRateLimitAttempt();
        return res.status(result.status).json({ success: false, message: result.message });
      }
      if (req.resetRateLimitAttempts) req.resetRateLimitAttempts();
      return res.json({ success: true, token: result.token, user: result.user });
    }

    if (role === 'ADMIN' || (!role && normalizedPath === 'local')) {
      const adminPassword = typeof password === 'string' ? password : pin;
      const result = await authenticateAdmin(adminPassword, normalizedPath);
      if (!result.ok) {
        if (result.status === 401 && req.recordRateLimitAttempt) req.recordRateLimitAttempt();
        return res.status(result.status).json({ success: false, message: result.message });
      }
      if (req.resetRateLimitAttempts) req.resetRateLimitAttempts();
      return res.json({ success: true, token: result.token, user: result.user });
    }

    return res.status(400).json({ success: false, message: 'Invalid login role specified.' });
  } catch (err) {
    return respondError(res, err);
  }
});

router.get('/auth/session', requireAuth, (req, res) => {
  return res.json({ success: true, user: req.user });
});

router.post('/auth/logout', (req, res) => {
  return res.json({ success: true, message: 'Logged out successfully.' });
});

router.post('/auth/change-password', passwordChangeRateLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    if (req.recordRateLimitAttempt) req.recordRateLimitAttempt();
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    const result = await changeAdminPassword({
      currentPassword,
      newPassword,
      confirmPassword
    });
    if (result.ok && req.resetRateLimitAttempts) {
      req.resetRateLimitAttempts();
    }
    return res.status(result.status).json({ success: result.ok, message: result.message });
  } catch (err) {
    return respondError(res, err);
  }
});

// ================= ADMIN-ONLY COMPANY SETTINGS =================
router.get('/admin/company-settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [localCfg, globalCfg] = await Promise.all([
      store.getLocalConfig(),
      store.getGlobalConfig()
    ]);
    res.json({
      success: true,
      data: {
        company: localCfg?.company || {},
        bank: localCfg?.bank || {},
        alertSettings: localCfg?.alertSettings || {},
        globalConfig: {
          usdRate: globalCfg?.usdRate ?? 330,
          lang: globalCfg?.lang || 'en'
        }
      }
    });
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.put('/admin/company-settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { company, bank, alertSettings, globalConfig } = req.body || {};
    const localUpdates = {};
    if (company && typeof company === 'object') localUpdates.company = company;
    if (bank && typeof bank === 'object') localUpdates.bank = bank;
    if (alertSettings && typeof alertSettings === 'object') localUpdates.alertSettings = alertSettings;

    const globalUpdates = globalConfig === undefined ? {} : cleanFields(globalConfig, ['usdRate', 'lang']);
    const { updatedLocal, updatedGlobal } = await transaction(async session => {
      const local = Object.keys(localUpdates).length > 0
        ? await store.updateLocalConfig(localUpdates, session) : await store.getLocalConfig(session);
      const global = Object.keys(globalUpdates).length > 0
        ? await store.updateGlobalConfig(globalUpdates, session) : await store.getGlobalConfig(session);
      return { updatedLocal: local, updatedGlobal: global };
    });

    res.json({
      success: true,
      data: {
        company: updatedLocal?.company || {},
        bank: updatedLocal?.bank || {},
        alertSettings: updatedLocal?.alertSettings || {},
        globalConfig: {
          usdRate: updatedGlobal?.usdRate ?? 330,
          lang: updatedGlobal?.lang || 'en'
        },
        localConfig: updatedLocal
      }
    });
  } catch (err) {
    respondError(res, err, 400);
  }
});

// ================= SYSTEM / DB STATUS =================
router.get('/system/health', (req, res) => res.json({ alive: true }));
router.get(['/system/status', '/system/readiness'], async (req, res) => {
  const db = await getDbStatus();
  const revision = process.env.RENDER_GIT_COMMIT;
  res.status(db.connected || req.path === '/system/status' ? 200 : 503)
    .json({ version: '2.2.0', revision: /^[a-f0-9]{40}$/i.test(revision || '') ? revision : undefined,
      timestamp: new Date().toISOString(), db });
});

// ================= GLOBAL PATH: MACHINERY MASTER (GLOBAL WAREHOUSE) =================
router.get('/global/inventory', requireAuth, async (req, res) => {
  try {
    const inventory = await store.getGlobalInventory();
    if (req.user.role === 'PARTNER') {
      const { expenseTotals } = await import('../../client/src/utils/chinaFinance.js');
      const rows = await chinaExpenses.list();
      const { categories, ...totals } = expenseTotals(rows);
      inventory.expenseTotals = totals;
    }
    res.json(inventory);
  } catch (error) {
    respondError(res, error);
  }
});

router.get('/global/machines', requireAuth, async (req, res) => {
  try {
    const machines = await store.getGlobalMachines();
    res.json(machines);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/global/machines', requireAuth, async (req, res) => {
  try {
    const created = await store.addGlobalMachine(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/global/machines/:id', requireAuth, async (req, res) => {
  try {
    const updated = await store.updateGlobalMachine(req.params.id, updateBody(req), mutationContext(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/global/machines/:id', requireAuth, async (req, res) => {
  try {
    await store.deleteGlobalMachine(req.params.id, mutationContext(req));
    res.json({ success: true, message: `SKU ${req.params.id} removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/global/reset-baseline', requireAuth, requireAdmin, (req, res) => {
  res.status(403).json({ success: false, message: 'Baseline reset is disabled on the ERP API.' });
});

// ================= GLOBAL PATH: APPAREL CLIENTS =================
router.get('/global/clients', requireAuth, async (req, res) => {
  try {
    const clients = await store.getGlobalClients();
    res.json(clients);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/global/clients', requireAuth, async (req, res) => {
  try {
    const created = await store.addGlobalClient(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/global/clients/:id', requireAuth, async (req, res) => {
  try {
    const updated = await store.updateGlobalClient(req.params.id, updateBody(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/global/clients/:id', requireAuth, async (req, res) => {
  try {
    await store.deleteGlobalClient(req.params.id);
    res.json({ success: true, message: `Client ${req.params.id} removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// Non-confidential profit allocation metadata linked from China Shipment items (for Global Sales creation)
router.get('/global/machine-ownership-rules', requireAuth, async (req, res) => {
  try {
    const rules = await store.getMachineOwnershipRules();
    res.json(rules);
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= GLOBAL PATH: SALES & AUDIT LEDGER =================
router.get('/global/sales', requireAuth, async (req, res) => {
  try {
    const sales = await store.getGlobalSales();
    res.json(sales);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/global/sales', requireAuth, async (req, res) => {
  try {
    const saleBody = { ...req.body };
    // Apply item-level ownership profit rule automatically for newly linked sales if not explicitly overridden
    if (!saleBody.ownershipCategory && saleBody.machineId) {
      const rules = await store.getMachineOwnershipRules();
      const matchedRule = rules.find(
        r => r.globalMachineId === saleBody.machineId || r.sourceSku === saleBody.machineId
      );
      if (matchedRule) {
        saleBody.ownershipCategory = matchedRule.ownershipCategory;
        saleBody.sourceShipmentId = matchedRule.sourceShipmentId;
        saleBody.sourceShipmentItemId = matchedRule.sourceShipmentItemId;
        saleBody.sourceSku = matchedRule.sourceSku;
        if (!req.body.profitAllocation) {
          saleBody.profitAllocation =
            matchedRule.ownershipCategory === 'GLOBAL_EXCLUSIVE' ? 'GLOBAL_100' : 'CONSORTIUM_50_50';
          saleBody.anujayaProfitShare = matchedRule.anujayaProfitShare;
          saleBody.globalProfitShare = matchedRule.globalProfitShare;
        }
      }
    }
    const created = await store.addGlobalSale(saleBody, mutationContext(req), req.body);
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/global/sales/:id', requireAuth, async (req, res) => {
  try {
    const updated = await store.updateGlobalSale(req.params.id, updateBody(req), mutationContext(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/global/sales/:id', requireAuth, async (req, res) => {
  try {
    await store.deleteGlobalSale(req.params.id);
    res.json({ success: true, message: `Sale #${req.params.id} permanently removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= GLOBAL PATH: PARTNER DISBURSEMENTS & SETTLEMENT =================
router.get('/global/disbursements', requireAuth, async (req, res) => {
  try {
    const disbs = await store.getGlobalDisbursements();
    res.json(disbs);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/global/disbursements', requireAuth, async (req, res) => {
  try {
    const created = await store.addGlobalDisbursement(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/global/disbursements/:id', requireAuth, async (req, res) => {
  try {
    const updated = await store.updateGlobalDisbursement(req.params.id, updateBody(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/global/disbursements/:id', requireAuth, async (req, res) => {
  try {
    await store.deleteGlobalDisbursement(req.params.id);
    res.json({ success: true, message: `Disbursement #${req.params.id} deleted.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= GLOBAL PATH: CONFIG (USD RATE & LANGUAGE) =================
router.get('/global/config', requireAuth, async (req, res) => {
  try {
    const cfg = await store.getGlobalConfig();
    res.json(cfg);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.put('/global/config', requireAuth, async (req, res) => {
  try {
    const updated = await store.updateGlobalConfig(req.body);
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

// ================= LOCAL PATH: MACHINERY MASTER (LOCAL YARD WAREHOUSE) =================
router.get('/local/machines', requireAuth, requireAdmin, async (req, res) => {
  try {
    const machines = await store.getLocalMachines(res.locals.diagnostics);
    res.json(machines);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/local/machines', requireAuth, requireAdmin, async (req, res) => {
  try {
    const created = await store.addLocalMachine(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/local/machines/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.updateLocalMachine(req.params.id, updateBody(req), mutationContext(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/local/machines/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await store.deleteLocalMachine(req.params.id, mutationContext(req));
    res.json({ success: true, message: `Local machine ${req.params.id} removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= LOCAL PATH: MASTER CUSTOMERS & FLEET AGREEMENTS =================
router.get('/local/rental-ledger', requireAuth, requireAdmin, async (req, res) => {
  try {
    const trace = res.locals.diagnostics;
    const ledger = await getLocalRentalLedger({ trace, options: trace.readOptions, compact: req.query.detail === 'summary',
      projected: req.query.detail !== 'full' });
    await sendRentalRead(res, ledger);
  } catch (err) {
    respondError(res, err);
  }
});

router.get('/local/customers', requireAuth, requireAdmin, async (req, res) => {
  try {
    const trace = res.locals.diagnostics;
    await sendRentalRead(res, await trace.measure('customers.query',
      () => store.getLocalCustomers(trace.customerReadOptions, trace, { full: req.query.detail === 'full' })));
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/local/customers', requireAuth, requireAdmin, async (req, res) => {
  try {
    const created = await store.addLocalCustomer(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.get('/local/customers/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await store.getLocalCustomer(req.params.id, { maxTimeMS: 15000, signal: AbortSignal.timeout(17000) }));
  } catch (err) {
    respondError(res, err);
  }
});

router.put('/local/customers/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.updateLocalCustomer(req.params.id, updateBody(req), mutationContext(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/local/customers/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await store.deleteLocalCustomer(req.params.id, mutationContext(req));
    res.json({ success: true, message: `Customer ${req.params.id} deleted.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= LOCAL PATH: PAYMENTS =================
router.get('/local/payments', requireAuth, requireAdmin, async (req, res) => {
  try {
    const trace = res.locals.diagnostics;
    await sendRentalRead(res, await trace.measure('payments.query', () => store.getLocalPayments(trace.readOptions)));
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/local/payments', requireAuth, requireAdmin, async (req, res) => {
  try {
    const created = await store.addLocalPayment(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/local/payments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.updateLocalPayment(req.params.id, updateBody(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/local/payments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await store.deleteLocalPayment(req.params.id);
    res.json({ success: true, message: `Payment ${req.params.id} removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= LOCAL PATH: SOURCING PARTNERS =================
router.get('/local/partners', requireAuth, requireAdmin, async (req, res) => {
  try {
    const partners = await store.getLocalPartners();
    res.json(partners);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/local/partners', requireAuth, requireAdmin, async (req, res) => {
  try {
    const created = await store.addLocalPartner(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/local/partners/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.updateLocalPartner(req.params.id, updateBody(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/local/partners/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await store.deleteLocalPartner(req.params.id);
    res.json({ success: true, message: `Partner ${req.params.id} removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= LOCAL PATH: EXPENSES =================
router.get('/local/expenses', requireAuth, requireAdmin, async (req, res) => {
  try {
    const expenses = await store.getLocalExpenses();
    res.json(expenses);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/local/expenses', requireAuth, requireAdmin, async (req, res) => {
  try {
    const created = await store.addLocalExpense(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/local/expenses/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.updateLocalExpense(req.params.id, updateBody(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/local/expenses/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await store.deleteLocalExpense(req.params.id);
    res.json({ success: true, message: `Expense ${req.params.id} removed.` });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= LOCAL PATH: CONFIG =================
router.get('/local/config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const trace = res.locals.diagnostics;
    await sendRentalRead(res, await trace.measure('config.query', () => store.getLocalConfig(undefined, trace.readOptions)));
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.put('/local/config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.updateLocalConfig(req.body);
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

// ================= AUTOMATED DUE DATES & ALERTS ENGINE =================
router.get('/alerts/overview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const trace = res.locals.diagnostics;
    await sendRentalRead(res, await getAlertsOverview({ trace, options: trace.readOptions, summary: req.query.summary === '1' }));
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/alerts/send/:customerId', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await triggerAlertEmailForCustomer(req.params.customerId);
    res.json(result.success ? { success: true, data: result.log } : { success: false, message: result.log.error });
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/alerts/send-batch', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await triggerBatchAlerts();
    res.json(result);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.get('/alerts/logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const logs = await store.getAlertLogs(50);
    res.json(logs);
  } catch (err) {
    respondError(res, err, 500);
  }
});

// Export Master Audit Data (Admin-Only; strictly excludes AdminAuth credentials/hashes)
router.get('/system/export-audit', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [
      globalMachines, globalSales, globalDisbursements, globalConfig,
      localMachines, localCustomers, localPayments, localPartners, localExpenses, localConfig, integrityEvents,
      operationalExpenses, customerOrders, invoiceRevisions, sparePartsData
    ] = await Promise.all([
      store.getGlobalMachines(), store.getGlobalSales(), store.getGlobalDisbursements(), store.getGlobalConfig(),
      store.getLocalMachines(), store.getLocalCustomers(), store.getLocalPayments(), store.getLocalPartners(),
      store.getLocalExpenses(), store.getLocalConfig(), store.getIntegrityEvents(),
      chinaExpenses.list(),
      require('../services/chinaCustomerOrders').list({}, true),
      require('../models/ChinaInvoiceRevision').find().lean(), spareParts.auditExport()
    ]);

    res.json({
      application: "ANUJAYA & GLOBAL ENTERPRISES ERP",
      version: "8.0-ENTERPRISE",
      exportTimestamp: new Date().toISOString(),
      globalModule: {
        machines: globalMachines,
        sales: globalSales,
        disbursements: globalDisbursements,
        config: globalConfig,
        operationalExpenses, customerOrders, invoiceRevisions
      },
      integrityEvents,
      spareParts: sparePartsData,
      localRentalModule: {
        machines: localMachines,
        customers: localCustomers,
        payments: localPayments,
        partners: localPartners,
        expenses: localExpenses,
        config: localConfig
      }
    });
  } catch (err) {
    respondError(res, err, 500);
  }
});

// ================= GLOBAL PATH: CHINA IMPORT & FINANCIAL SETTLEMENTS =================
router.get('/global/china-shipments', requireAuth, requireAdmin, async (req, res) => {
  try {
    const shipments = await store.getChinaShipments();
    res.json(shipments);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.get('/global/china-shipments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const shipment = await store.getChinaShipment(req.params.id);
    if (!shipment) return res.status(404).json({ error: "China Shipment not found" });
    res.json(shipment);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.post('/global/china-shipments', requireAuth, requireAdmin, async (req, res) => {
  try {
    const created = await store.addChinaShipment(req.body, mutationContext(req));
    res.status(201).json(created);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.put('/global/china-shipments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const data = cleanFields(req.body, ['status', 'historicalReviewFlags']);
    const shipment = await store.getChinaShipment(req.params.id);
    if (!shipment) fail(404, 'Shipment not found.');
    if (data.status && ['received', 'closed'].includes(data.status) &&
        !shipment.items?.every(item => item.qtyReceived === item.qtyOrdered)) {
      fail(409, 'Record physical intake before marking the shipment received or closed.');
    }
    if (data.historicalReviewFlags) {
      if (!Array.isArray(data.historicalReviewFlags)) fail(400, 'Invalid review flags.');
      if (req.body.__v !== (shipment.__v ?? 0)) fail(409, 'Shipment changed. Refresh it before retrying.');
      const byId = new Map(data.historicalReviewFlags.map(flag => [flag.recordId, flag.status]));
      data.historicalReviewFlags = shipment.historicalReviewFlags.map(flag => ({
        ...flag, status: byId.get(flag.recordId) ?? flag.status
      }));
    }
    const updated = await store.updateChinaShipment(shipment.id, data, shipment.__v ?? 0);
    if (!updated) return res.status(404).json({ error: "Shipment not found" });
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

router.delete('/global/china-shipments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await store.deleteChinaShipment(req.params.id);
    res.json(result);
  } catch (err) {
    respondError(res, err, 500);
  }
});

router.put('/global/china-shipments/:id/items/:itemId/warehouse-sku', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await verifyChinaItemSku(req.params.id, req.params.itemId, req.body, mutationContext(req)));
  } catch (error) {
    respondError(res, error);
  }
});

// Inventory Goods Receipt & Stock Intake
router.post('/global/china-shipments/:id/goods-receipt', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = await store.receiveChinaShipmentStock(req.params.id, req.body, mutationContext(req));
    res.json(updated);
  } catch (err) {
    respondError(res, err, 400);
  }
});

// Embedded shipment ledgers share one versioned shipment document.
const shipmentLedgers = {
  'partner-receipts': { field: 'partnerReceipts', reference: 'receiptId', prefix: 'PR' },
  'supplier-payments': { field: 'supplierPayments', reference: 'trxId', prefix: 'SP' },
  'intermediary-advances': { field: 'intermediaryAdvances', prefix: 'ADV' },
  'customs-expenses': { field: 'customsExpenses', prefix: 'CE' }
};

for (const [path, ledger] of Object.entries(shipmentLedgers)) {
  const url = `/global/china-shipments/:id/${path}`;
  const model = { schema: ChinaShipment.schema.path(ledger.field).schema };
  const mutateLedger = async (req, res) => {
    try {
      const id = req.params.id;
      const action = req.method;
      const body = { ...(req.body || {}) };
      delete body.recordedBy;
      const update = action === 'DELETE' ? {} : modelFields(model, body, ['id']);
      if (ledger.field === 'supplierPayments' && action === 'POST' && update.settledLkr === undefined) {
        update.settledLkr = numeric(Math.round((update.foreignAmount ?? 0) * (update.appliedFxRate ?? 0) * 100) / 100, 'Settled amount');
      }
      if (action === 'POST' && ledger.reference && !update[ledger.reference]) fail(400, 'Enter a transaction reference.');
      if (action === 'POST' && ['partnerReceipts', 'intermediaryAdvances'].includes(ledger.field) &&
          !Object.hasOwn(update, 'amountLkr')) fail(400, 'Enter the amount in LKR.');
      const result = await runMutation(`china:${id}:${path}:${action}:${req.params.recordId || ''}`, body, mutationContext(req),
        async (session, audit) => {
          const shipment = await ChinaShipment.findOne({ id }).session(session).lean();
          if (!shipment) fail(404, 'Shipment not found.');
          if (update.intermediaryId && !shipment.intermediaries?.some(item => item.id === update.intermediaryId)) {
            fail(400, 'Intermediary is not registered on this shipment.');
          }
          const records = shipment[ledger.field] || [];
          if (['supplierPayments', 'customsExpenses'].includes(ledger.field)) {
            await lockChinaCosts(session);
            if (action !== 'DELETE') {
              const prior = records.find(record => record.id === req.params.recordId);
              await chinaExpenses.ensureShipmentCostDistinct(id, { ...prior, ...update }, session);
            }
          }
          let write;
          let arrayFilters;
          let recordId = req.params.recordId;
          if (action === 'POST') {
            recordId = `${ledger.prefix}-${randomUUID()}`;
            if (ledger.reference && records.some(record => record[ledger.reference] === update[ledger.reference])) {
              fail(409, 'This transaction reference already exists on the shipment.');
            }
            write = { $push: { [ledger.field]: { ...update, id: recordId } } };
          } else {
            const existing = records.find(record => record.id === recordId);
            if (!existing) fail(404, 'Ledger record not found.');
            if (action === 'PUT' && body.updatedAt &&
                new Date(body.updatedAt).getTime() !== existing.updatedAt?.getTime()) {
              fail(409, 'This ledger record changed. Refresh it before retrying.');
            }
            if (ledger.reference && update[ledger.reference] &&
                records.some(record => record.id !== recordId && record[ledger.reference] === update[ledger.reference])) {
              fail(409, 'This transaction reference already exists on the shipment.');
            }
            if (action === 'DELETE') {
              write = { $pull: { [ledger.field]: { id: recordId } } };
            } else {
              const prefix = ledger.field + '.$[target].';
              const fields = Object.fromEntries(Object.entries(update).map(([field, value]) => [prefix + field, value]));
              fields[prefix + 'updatedAt'] = new Date();
              write = { $set: fields };
              arrayFilters = [{ 'target.id': recordId }];
            }
          }
          await audit(`china.${path}.${action.toLowerCase()}`, { shipmentId: id, recordId });
          const updated = await ChinaShipment.findByIdAndUpdate(shipment._id, { ...write, $inc: { __v: 1 } },
            { returnDocument: 'after', runValidators: true, session, arrayFilters }).lean();
          return updated;
        }, { requireKey: action === 'POST', replay: async shipmentId => store.getChinaShipment(shipmentId) });
      res.json(withSummary(result));
    } catch (err) {
      respondError(res, err);
    }
  };
  router.post(url, requireAuth, requireAdmin, mutateLedger);
  router.put(`${url}/:recordId`, requireAuth, requireAdmin, mutateLedger);
  router.delete(`${url}/:recordId`, requireAuth, requireAdmin, mutateLedger);
}

module.exports = router;
