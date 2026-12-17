import { saleAmounts } from './saleAmounts.js';

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit'
});

export function businessDay(value = new Date()) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const instant = new Date(value);
  if (!value || !Number.isFinite(+instant)) return '';
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value: part }) => [type, part]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function monthRange(month) {
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) return {};
  const next = new Date(month + '-01T00:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1, 0);
  const last = next.getUTCDate();
  return { start: month + '-01', end: month + '-' + last };
}

export function reportingRange(period, value, end, today = businessDay()) {
  if (period === 'custom') return { start: value, end };
  if (period === 'all') return {};
  if (period === 'month') return monthRange(value);
  if (period === 'previous') {
    const previous = new Date(today.slice(0, 7) + '-01T00:00:00Z');
    previous.setUTCDate(0);
    return monthRange(previous.toISOString().slice(0, 7));
  }
  if (period === 'year' || period === 'currentYear') {
    const year = period === 'currentYear' ? today.slice(0, 4) : value;
    return /^\d{4}$/.test(year) ? { start: year + '-01-01', end: year + '-12-31' } : {};
  }
  return monthRange(today.slice(0, 7));
}

export function inPeriod(day, { start, end } = {}) {
  return (!start || Boolean(day && day >= start)) && (!end || Boolean(day && day <= end));
}

export function expenseTotals(expenses, period) {
  let incurred = 0, paid = 0, outstanding = 0, cashPaid = 0, anujaya = 0, global = 0, unallocated = 0;
  const categories = new Map();
  for (const expense of expenses) {
    for (const entry of expense.paymentHistory) {
      if (inPeriod(entry.paymentDate, period)) cashPaid += Math.round(entry.amountLkr * 100);
    }
    if (expense.status !== 'ACTIVE' || !inPeriod(expense.expenseDate, period)) continue;
    const amount = Math.round(expense.amountLkr * 100);
    incurred += amount;
    paid += Math.round(expense.paidAmountLkr * 100);
    outstanding += Math.round(expense.outstandingAmountLkr * 100);
    anujaya += Math.round(expense.anujayaExpenseLkr * 100);
    global += Math.round(expense.globalExpenseLkr * 100);
    if (expense.allocationScope === 'UNALLOCATED') unallocated += amount;
    categories.set(expense.category, (categories.get(expense.category) || 0) + amount);
  }
  return { incurred: incurred / 100, paid: paid / 100, outstanding: outstanding / 100, cashPaid: cashPaid / 100,
    anujaya: anujaya / 100, global: global / 100, unallocated: unallocated / 100,
    categories: Array.from(categories, ([name, amount]) => [name, amount / 100]) };
}

export function businessProfit(sales, machines, rate, expenses, period) {
  const catalog = new Map(machines.map(machine => [machine.id, machine]));
  let revenue = 0, cost = 0;
  for (const sale of sales) {
    if (sale.cancelled || !inPeriod(businessDay(sale.date), period)) continue;
    const amount = saleAmounts(sale, catalog.get(sale.machineId), rate);
    revenue += amount.totalRevenue;
    cost += amount.totalCost;
  }
  const operating = expenseTotals(expenses, period);
  const grossProfit = revenue - cost;
  const netProfit = grossProfit - operating.incurred;
  return { revenue, cost, grossProfit, netProfit, margin: revenue > 0 ? netProfit / revenue * 100 : 0, ...operating };
}

export function csvCell(value) {
  const cell = String(value ?? '');
  const safe = typeof value !== 'number' && /^(?:[\t\r\n]|\s*[=+@-])/.test(cell) ? "'" + cell : cell;
  return '"' + safe.replaceAll('"', '""') + '"';
}
