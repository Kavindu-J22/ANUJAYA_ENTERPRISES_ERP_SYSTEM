const { randomUUID } = require('node:crypto');
const store = require('../data/store');
const { sendRentalDueAlertEmail } = require('./emailService');

function parseMonthYear(monthStr) {
  if (!monthStr) return { year: 2026, monthIndex: 7 };
  const parts = monthStr.split(" ");
  const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const mIdx = monthNames.indexOf(parts[0]);
  const y = parseInt(parts[1]) || 2026;
  return { year: y, monthIndex: mIdx >= 0 ? mIdx : 7 };
}

function getDaysInMonth(year, monthIndex) {
  return new Date(year, monthIndex + 1, 0).getDate();
}

function isMachineRentedInTargetMonth(rental, targetYM) {
  if (!rental) return false;

  if (rental.startDate) {
    const [sYear, sMonth] = rental.startDate.split("-").map(Number);
    const startYM = { year: sYear, month: sMonth - 1 };
    if (startYM.year > targetYM.year || (startYM.year === targetYM.year && startYM.month > targetYM.month)) {
      return false;
    }
  }

  const retDate = rental.returnDate || rental.returnDetails?.returnDate;
  if (retDate) {
    const [rYear, rMonth] = retDate.split("-").map(Number);
    const retYM = { year: rYear, month: rMonth - 1 };
    // If returned in a previous month, excluded
    if (retYM.year < targetYM.year || (retYM.year === targetYM.year && retYM.month < targetYM.month)) {
      return false;
    }
    return true;
  }

  if (rental.status === "Returned") return false;
  return rental.status === "Active";
}

function calculateMachineRentForMonth(rental, { year: tYear, monthIndex: tMonthIndex }) {
  if (!rental) return 0;
  const baseMonthly = Number(rental.rentRate || 0);
  if (!rental.startDate || !rental.isProratedFirstMonth) return baseMonthly;

  const [sYear, sMonth, sDay] = rental.startDate.split("-").map(Number);

  if (sYear === tYear && (sMonth - 1) === tMonthIndex) {
    const totalDays = getDaysInMonth(tYear, tMonthIndex);
    const billableDays = Math.max(1, totalDays - sDay + 1);
    return Math.round((baseMonthly / totalDays) * billableDays);
  }
  return baseMonthly;
}

function getActiveRentForCustomerInMonth(customer, month) {
  if (!Array.isArray(customer.rentals)) return 0;
  let sum = 0;
  for (const rental of customer.rentals) {
    if (isMachineRentedInTargetMonth(rental, month)) sum += calculateMachineRentForMonth(rental, month);
  }
  return sum;
}

function createAlertCalculation(localConfig, payments) {
  const targetMonth = localConfig.activeMonth || 'August 2026';
  const allMonths = localConfig.allMonths || ['August 2026'];
  const parse = name => {
    const { year, monthIndex } = parseMonthYear(name);
    return { year, monthIndex, month: monthIndex };
  };
  const priorMonths = [];
  // Resolve duplicate month labels to their first occurrence, as in the original recursion.
  let index = allMonths.indexOf(targetMonth);
  while (index > 0) {
    const name = allMonths[index - 1];
    priorMonths.push({ name, date: parse(name) });
    index = allMonths.indexOf(name);
  }
  priorMonths.reverse();
  const trackedMonths = new Set([targetMonth, ...priorMonths.map(month => month.name)]);
  const paidByCustomer = new Map();
  for (const payment of payments || []) {
    if (!payment || Number.isNaN(payment.customerId) || !trackedMonths.has(payment.month)) continue;
    let months = paidByCustomer.get(payment.customerId);
    if (!months) {
      months = new Map();
      paidByCustomer.set(payment.customerId, months);
    }
    months.set(payment.month, (months.get(payment.month) ?? 0) + Number(payment.amount || 0));
  }
  return { targetMonth, targetDate: parse(targetMonth), priorMonths, paidByCustomer };
}

function getCustomerOpeningArrears(customer, priorMonths, paid) {
  let arrears = Number(customer.baseOpeningBalance || 0);
  for (const { name, date } of priorMonths) {
    arrears = arrears + getActiveRentForCustomerInMonth(customer, date) - (paid?.get(name) ?? 0);
  }
  return arrears;
}

function computeCustomerAlertDetails(customer, localConfig, payments) {
  return calculateAlertDetails(customer, localConfig, () => createAlertCalculation(localConfig, payments));
}

function calculateAlertDetails(customer, localConfig, getCalculation, trace) {
  if (customer.isArchived) return null;
  const activeRentals = (customer.rentals || []).filter(rental => rental.status === 'Active');
  if (!activeRentals.length) return null;

  const { targetMonth, targetDate, priorMonths, paidByCustomer } = getCalculation();
  const customerPayments = paidByCustomer.get(customer.id);
  const activeRent = getActiveRentForCustomerInMonth(customer, targetDate);
  const calculateArrears = () => getCustomerOpeningArrears(customer, priorMonths, customerPayments);
  const arrears = trace ? trace.measureSync('alerts.arrears', calculateArrears) : calculateArrears();
  const paid = customerPayments?.get(targetMonth) ?? 0;
  const currentTotalDue = arrears + activeRent - paid;

  // Determine scheduled due date: default is 5th of current target month (or customer.billingCycleDay)
  const { year, monthIndex } = targetDate;
  const dueDay = customer.billingCycleDay || (localConfig.alertSettings && localConfig.alertSettings.dueDayOfMonth) || 5;
  const scheduledDueDate = new Date(year, monthIndex, dueDay);

  // Compare with current system time
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const diffTime = scheduledDueDate.getTime() - today.getTime();
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

  let alertType = null;
  let urgency = 'NORMAL';

  // Only trigger alerts if there is an outstanding amount to pay
  if (currentTotalDue > 0) {
    if (diffDays < 0) {
      alertType = 'OVERDUE';
      urgency = 'CRITICAL';
    } else if (diffDays === 0) {
      alertType = 'DUE_TODAY';
      urgency = 'HIGH';
    } else if (diffDays > 0 && diffDays <= 3) {
      alertType = '3_DAYS';
      urgency = 'HIGH';
    } else if (diffDays > 3 && diffDays <= 7) {
      alertType = '7_DAYS';
      urgency = 'MEDIUM';
    }
  }

  const formattedDueDate = `${scheduledDueDate.getFullYear()}-${String(scheduledDueDate.getMonth() + 1).padStart(2, '0')}-${String(dueDay).padStart(2, '0')}`;

  const result = () => ({
    customer,
    customerId: customer.id,
    customerName: customer.name,
    customerPhone: customer.phone,
    customerEmail: customer.email,
    activeRentals,
    activeRentCount: activeRentals.length,
    monthlyRent: activeRent,
    arrears,
    paidInMonth: paid,
    totalBalanceDue: currentTotalDue,
    dueDate: formattedDueDate,
    daysDiff: diffDays,
    alertType, // '7_DAYS' | '3_DAYS' | 'DUE_TODAY' | 'OVERDUE' | null
    urgency,
    isAlertActive: !!alertType
  });
  return trace ? trace.measureSync('alerts.result', result) : result();
}

async function readLedger({ trace, options, summary = false, projected = false } = {}) {
  const read = (stage, query) => trace ? trace.measure(stage, query) : query();
  const [customers, payments, localConfig] = await Promise.all([
    read('customers.query', () => summary ? store.getAlertCustomers(options) :
      store.getLocalCustomers(trace?.customerReadOptions || options, trace, { full: !projected })),
    read('payments.query', () => store.getLocalPayments(options, summary ? 'customerId month amount' : undefined)),
    read('config.query', () => store.getLocalConfig(undefined, options))
  ]);
  options?.signal?.throwIfAborted();
  if (trace) Object.assign(trace.counts, {
    customers: customers.length,
    rentals: customers.reduce((count, customer) => count + (Array.isArray(customer.rentals) ? customer.rentals.length : 0), 0),
    payments: payments.length
  });
  return { customers, payments, localConfig };
}

async function getLocalRentalLedger(settings = {}) {
  const { customers, payments, localConfig } = await readLedger(settings);
  return { customers, payments, alerts: buildAlertsOverview(customers, payments, localConfig, settings) };
}

async function getAlertsOverview(settings = {}) {
  const { customers, payments, localConfig } = await readLedger(settings);
  return buildAlertsOverview(customers, payments, localConfig, { ...settings, compact: settings.summary, activeOnly: settings.summary });
}

function buildAlertsOverview(customers, payments, localConfig, settings = {}) {
  const run = () => calculateAlertsOverview(customers, payments, localConfig, settings);
  return settings.trace ? settings.trace.measureSync('alerts.overview', run) : run();
}

function calculateAlertsOverview(customers, payments, localConfig, { compact, trace, activeOnly } = {}) {
  let calculation;
  const getCalculation = () => calculation ??= createAlertCalculation(localConfig, payments);
  const allAlertStatuses = [];
  const activeAlerts = [];

  let count7Days = 0;
  let count3Days = 0;
  let countDueToday = 0;
  let countOverdue = 0;
  let trackedCount = 0;

  for (const c of customers) {
    const details = calculateAlertDetails(c, localConfig, getCalculation, trace);
    if (!details) continue;
    trackedCount++;
    if (activeOnly && !details.isAlertActive) continue;

    const row = compact ? compactAlert(details) : details;
    if (!activeOnly) allAlertStatuses.push(row);

    if (details.isAlertActive) {
      activeAlerts.push(row);
      if (details.alertType === '7_DAYS') count7Days++;
      if (details.alertType === '3_DAYS') count3Days++;
      if (details.alertType === 'DUE_TODAY') countDueToday++;
      if (details.alertType === 'OVERDUE') countOverdue++;
    }
  }

  // Sort active alerts by urgency: OVERDUE, DUE_TODAY, 3_DAYS, 7_DAYS
  const urgencyWeight = { 'OVERDUE': 4, 'DUE_TODAY': 3, '3_DAYS': 2, '7_DAYS': 1 };
  const sort = () => activeAlerts.sort((a, b) => (urgencyWeight[b.alertType] || 0) - (urgencyWeight[a.alertType] || 0));
  if (trace) {
    trace.measureSync('alerts.order', sort);
    trace.counts.trackedAlerts = trackedCount;
    trace.counts.activeAlerts = activeAlerts.length;
  } else sort();

  return {
    counts: {
      total: activeAlerts.length,
      sevenDays: count7Days,
      threeDays: count3Days,
      dueToday: countDueToday,
      overdue: countOverdue
    },
    activeAlerts,
    ...(!activeOnly && { allTracked: allAlertStatuses }),
    activeMonth: localConfig.activeMonth
  };
}

function compactAlert({ customer, activeRentals, customerPhone, customerEmail, ...summary }) {
  return { ...summary, customer: { code: customer.code } };
}

async function triggerAlertEmailForCustomer(customerId) {
  const [customers, payments, localConfig] = await Promise.all([
    store.getLocalCustomers(),
    store.getLocalPayments(),
    store.getLocalConfig()
  ]);

  const customer = customers.find(c => c.id === customerId);
  if (!customer) throw new Error("Customer not found");

  const alertDetails = computeCustomerAlertDetails(customer, localConfig, payments);
  if (!alertDetails) throw new Error("No active rentals for this customer");

  const alertTypeToUse = alertDetails.alertType || (alertDetails.daysDiff < 0 ? 'OVERDUE' : 'UPCOMING');

  const targetMonth = parseMonthYear(localConfig.activeMonth || "August 2026");
  const res = await sendRentalDueAlertEmail({
    customer,
    alertType: alertTypeToUse,
    daysDiff: alertDetails.daysDiff,
    dueDate: alertDetails.dueDate,
    amountDue: alertDetails.totalBalanceDue,
    activeRentals: (alertDetails.activeRentals || []).map(r => ({
      ...(r.toObject ? r.toObject() : r),
      effectiveRent: calculateMachineRentForMonth(r, targetMonth)
    })),
    bankInfo: localConfig.bank
  });

  const logEntry = {
    id: "AL-" + randomUUID(),
    customerId: customer.id,
    customerName: customer.name,
    alertType: alertTypeToUse,
    daysDiff: alertDetails.daysDiff,
    dueDate: alertDetails.dueDate,
    amountDue: alertDetails.totalBalanceDue,
    recipientEmail: res.recipient,
    status: res.success ? 'SENT' : 'FAILED',
    error: res.error || null,
    sentAt: new Date()
  };

  await store.addAlertLog(logEntry);

  return { success: res.success, log: logEntry, details: alertDetails };
}

async function triggerBatchAlerts() {
  const overview = await getAlertsOverview();
  const results = [];

  for (const alert of overview.activeAlerts) {
    try {
      const res = await triggerAlertEmailForCustomer(alert.customerId);
      results.push(res);
    } catch (err) {
      results.push({ success: false, customerId: alert.customerId, error: err.message });
    }
  }

  return { totalTriggered: results.length, results };
}

module.exports = {
  getLocalRentalLedger,
  getAlertsOverview,
  buildAlertsOverview,
  triggerAlertEmailForCustomer,
  triggerBatchAlerts,
  computeCustomerAlertDetails
};
