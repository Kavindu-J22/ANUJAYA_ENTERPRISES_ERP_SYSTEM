const Expense = require('../models/ChinaOperationalExpense');
const Order = require('../models/ChinaCustomerOrder');
const expense = require('../services/chinaOperationalExpenses');
const order = require('../services/chinaCustomerOrders');
const store = require('../data/store');
const { requireAuth, requireAdmin } = require('../services/authService');
const { fail, transaction } = require('../services/integrity');
const { range, cents } = require('../services/chinaTransactions');

module.exports = function chinaOperations(router, respondError, mutationContext) {
  const handle = (fn, success = 200) => [requireAuth, requireAdmin, async (req, res) => {
    try {
      res.status(success).json(await fn(req));
    } catch (err) {
      respondError(res, err);
    }
  }];
  const mutate = (service, action) => req => service.write(action, req.params.id, req.body, mutationContext(req));
  async function find(Model, id) {
    const row = await Model.findOne({ id }).lean();
    if (!row || row.orderStatus === 'DELETED') fail(404, 'Record not found.');
    return row;
  }

  const expenses = '/global/china-operational-expenses';
  router.get(expenses, ...handle(req => expense.list(req.query)));
  router.get(expenses + '/summary', ...handle(async req => {
    const report = await import('../../client/src/utils/chinaFinance.js');
    const period = range(req.query, 'expenseDate', {});
    return transaction(async session => {
      const expenses = await Expense.find().session(session).lean();
      const sales = await store.getGlobalSales(session);
      const machines = await store.getGlobalMachines(session);
      const config = await store.getGlobalConfig(session);
      const calculate = dates => report.businessProfit(sales, machines, config.usdRate || 330, expenses, dates);
      return { period, selected: calculate(period), monthly: calculate(report.reportingRange('current')), allTime: calculate() };
    });
  }));
  router.get(expenses + '/:id', ...handle(req => find(Expense, req.params.id)));
  router.post(expenses, ...handle(mutate(expense, 'create'), 201));
  router.put(expenses + '/:id', ...handle(mutate(expense, 'edit')));
  router.delete(expenses + '/:id', ...handle(mutate(expense, 'void')));
  router.post(expenses + '/:id/payments', ...handle(mutate(expense, 'pay')));
  router.post(expenses + '/:id/restore', ...handle(mutate(expense, 'restore')));

  const orders = '/global/china-customer-orders';
  router.get(orders, ...handle(req => order.list(req.query)));
  router.get(orders + '/summary', ...handle(async req => {
    const rows = await order.list(req.query);
    const summary = { total: rows.length, pending: 0, approved: 0, cancelled: 0, approvedValue: 0, outstanding: 0 };
    for (const item of rows) {
      summary[item.orderStatus.toLowerCase()]++;
      if (item.orderStatus !== 'APPROVED') continue;
      summary.approvedValue += cents(item.totalAmountLkr, 'Order total');
      summary.outstanding += cents(item.outstandingAmountLkr, 'Outstanding');
    }
    return { ...summary, approvedValue: summary.approvedValue / 100, outstanding: summary.outstanding / 100 };
  }));
  router.get(orders + '/:id', ...handle(req => find(Order, req.params.id)));
  router.get(orders + '/:id/invoice', ...handle(async req => order.invoice(await find(Order, req.params.id))));
  router.post(orders, ...handle(mutate(order, 'create'), 201));
  router.put(orders + '/:id', ...handle(mutate(order, 'edit')));
  router.delete(orders + '/:id', ...handle(mutate(order, 'delete')));
  for (const [path, action] of [['approve', 'approve'], ['revise', 'revise'], ['cancel', 'cancel'], ['payments', 'pay']]) {
    router.post(orders + '/:id/' + path, ...handle(mutate(order, action)));
  }
};
