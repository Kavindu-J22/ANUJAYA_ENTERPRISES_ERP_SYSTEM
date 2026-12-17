import React, { useState } from 'react';
import { businessProfit, reportingRange } from '../../../utils/chinaFinance';
import { Metrics, PeriodFilter, ProfitCards } from './ChinaOperationControls';
import { initialPeriod, money, periodRange } from './chinaOperationState';

export function ChinaProfitReport({ sales, machines, expenses, rate, compact = false }) {
  const [period, setPeriod] = useState(initialPeriod);
  const monthly = businessProfit(sales, machines, rate, expenses, reportingRange('current'));
  const overall = businessProfit(sales, machines, rate, expenses);
  if (compact) return <Metrics values={[
    ['Current month operating expenses', money(monthly.incurred)], ['Current month net profit', money(monthly.netProfit)],
    ['All-time operating expenses', money(overall.incurred)], ['Overall net profit', money(overall.netProfit)]
  ]} />;
  const range = periodRange(period);
  const report = businessProfit(sales, machines, rate, expenses, range);
  return <section className="space-y-3 rounded-2xl border border-carbon-800 p-4">
    <div className="flex flex-wrap items-end gap-3">
      <h2 className="mr-auto text-base font-bold text-white">Global Profit After Operational Expenses</h2>
      <PeriodFilter period={period} setPeriod={setPeriod} />
    </div>
    <ProfitCards report={report} monthly={monthly} overall={overall} />
    <p className="text-sm text-slate-400">Sales and expenses use their business dates in Asia/Colombo. Expense payments use the date cash was paid.</p>
  </section>;
}

