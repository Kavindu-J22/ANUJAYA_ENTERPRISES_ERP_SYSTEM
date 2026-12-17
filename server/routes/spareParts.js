const express = require('express');
const { requireAuth, requireAdmin } = require('../services/authService');
const { fail, transaction } = require('../services/integrity');
const { Product, Balance, Movement, InventoryEvent, Sale, Correction } = require('../models/spareParts');
const auth = require('../services/sparePartAuth');
const inventory = require('../services/sparePartInventory');
const sales = require('../services/sparePartSales');

function routes(respondError, mutationContext) {
  const router = express.Router();
  const handle = (work, status = 200) => async (req, res) => {
    try {
      res.status(status).json(await work(req));
    } catch (error) {
      if (error.status === 429) res.set('Retry-After', '900');
      respondError(res, error);
    }
  };
  const cashier = (work, status) => handle(async req => {
    req.user = await auth.identity(req);
    if (Object.hasOwn(req.query, 'yard')) {
      fail(403, 'The cashier session determines the yard.');
    }
    return work(req);
  }, status);

  router.post('/auth/login', handle(authRequest => auth.login(authRequest.body)));
  router.get('/auth/session', handle(async req => ({ user: await auth.identity(req, true) })));
  router.post('/auth/setup', handle(async req => auth.finishSetup(await auth.identity(req, true), req.body)));
  router.post('/auth/logout', handle(async req => {
    await auth.logout(await auth.identity(req, true));
    return { revoked: true };
  }));

  router.use('/admin', requireAuth, requireAdmin);
  router.get(['/admin/inventory', '/admin/products'], handle(() => inventory.inventory()));
  router.post('/admin/products', handle(req => inventory.createProduct(req.body, mutationContext(req)), 201));
  router.put('/admin/products/:id', handle(req => inventory.changeProduct(req.params.id, req.body, mutationContext(req))));
  router.delete('/admin/products/:id', handle(req => inventory.changeProduct(req.params.id, req.body, mutationContext(req), true)));
  for (const [path, action] of [['receipts', 'receipt'], ['transfers', 'transfer'], ['adjustments', 'adjustment']]) {
    router.post('/admin/stock-' + path, handle(req => inventory.writeStock(action, req.body, mutationContext(req)), 201));
  }
  router.get('/admin/stock-movements', handle(req => Movement.find({
    ...(req.query.productId && { productId: String(req.query.productId) }),
    ...(req.query.yard && { yard: auth.yardId(req.query.yard) })
  }).sort({ createdAt: -1, _id: -1 }).limit(1000).lean()));
  router.get('/admin/reconciliation', handle(() => transaction(inventory.reconcile)));
  router.get('/admin/sales', handle(req => sales.sales(req.query)));
  router.get('/admin/sales/:id', handle(async req => transaction(async session => {
    const sale = await sales.saleDetails(req.params.id, null, session);
    const corrections = await Correction.find({ saleId: sale.id }).sort({ createdAt: 1 }).session(session).lean();
    return { sale, corrections };
  })));
  router.get('/admin/sales/:id/bill', handle(async req => sales.bill(await sales.saleDetails(req.params.id))));
  router.post('/admin/sales/:id/returns', handle(req => sales.correct(req.params.id, req.body, mutationContext(req)), 201));
  router.post('/admin/returns/:id/refunds', handle(req => sales.refundCorrection(req.params.id, req.body, mutationContext(req))));
  router.get(['/admin/reports', '/admin/maintenance'], handle(req => sales.report(req.query, req.query.yard ? auth.yardId(req.query.yard) : null)));
  router.get('/admin/yard-accounts', handle(auth.accounts));
  router.post('/admin/yard-accounts/:yard/change-password', handle(req =>
    auth.administer(req.params.yard, req.body, mutationContext(req).actor)));

  router.get(['/yard/inventory', '/yard/products'], cashier(req => inventory.inventory(req.user.yard)));
  router.get('/yard/dashboard', cashier(async req => {
    const day = inventory.businessDay();
    const report = await sales.report({ start: day.slice(0, 7) + '-01' }, req.user.yard);
    const products = await inventory.inventory(req.user.yard);
    return { report, lowStock: products.filter(product => !product.archived && product.quantity <= product.reorderLevel) };
  }));
  router.get('/yard/sales', cashier(req => sales.sales(req.query, req.user.yard)));
  router.post('/yard/sales', cashier(req => sales.checkout(req.user.yard, req.body, mutationContext(req)), 201));
  router.get('/yard/sales/:id', cashier(req => sales.saleDetails(req.params.id, req.user.yard)));
  router.get('/yard/sales/:id/bill', cashier(async req => sales.bill(await sales.saleDetails(req.params.id, req.user.yard))));
  router.get(['/yard/reports', '/yard/profit'], cashier(req => sales.report(req.query, req.user.yard)));
  return router;
}

function auditExport() {
  return transaction(async session => ({
    products: await Product.find().session(session).lean(),
    balances: await Balance.find().session(session).lean(),
    movements: await Movement.find().session(session).lean(),
    inventoryEvents: await InventoryEvent.find().session(session).lean(),
    sales: await Sale.find().session(session).lean(),
    corrections: await Correction.find().session(session).lean(),
    maintenance: await sales.reportData({}, null, session),
    reconciliation: await inventory.reconcile(session)
  }));
}
module.exports = { routes, auditExport };
