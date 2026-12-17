import React, { useState } from 'react';
import { ChinaPrint, Field, Metrics, PeriodFilter, Table } from '../global/ChinaImport/ChinaOperationControls';
import { button, grid, periodRange } from '../global/ChinaImport/chinaOperationState';
import { lkr, monthLabel, useSpareResource, yardChoices, yards } from './sparePartsUi';

const headings = ['Month', 'Yard', 'Bills', 'Units', 'Revenue', 'COGS', 'Profit', 'Maintenance', 'Final profit'];
const cells = row => [row.month + ':' + row.yard, monthLabel(row.month) + (row.partial ? ' (partial estimate)' : ''), yards[row.yard],
  row.sales, row.units, lkr(row.revenueMinor), lkr(row.costMinor), lkr(row.profitMinor), lkr(row.maintenanceMinor), lkr(row.finalMinor)];

function Summary({ title, totals }) {
  return <section className="space-y-2">
    <h3 className="font-bold text-white">{title}</h3>
    <Metrics values={[
      ['Net sales revenue', lkr(totals.revenueMinor)], ['Net COGS', lkr(totals.costMinor)],
      ['Profit before maintenance', lkr(totals.profitMinor)], ['5% maintenance allocation', lkr(totals.maintenanceMinor)],
      ['Final profit', lkr(totals.finalMinor)], ['Units sold, net', totals.units],
      ['Completed bills', totals.sales], ['Average net bill value', lkr(totals.sales ? Math.round(totals.revenueMinor / totals.sales) : 0)],
      ['Retail total', lkr(totals.retailMinor)], ['Wholesale total', lkr(totals.wholesaleMinor)],
      ['Sales reversals', lkr(totals.reversalMinor)], ['Actual refunds', lkr(totals.refundMinor)],
      ['Unsellable returns at cost', lkr(totals.damagedMinor)], ['Stock adjustment loss at cost', lkr(totals.adjustmentLossMinor)]
    ]} />
    <p className="text-sm text-slate-300">{Object.entries(totals.payments).map(([method, amount]) => method + ' ' + lkr(amount)).join(' · ')}</p>
  </section>;
}

export function SpareReports({ admin, version, heading = 'Profit & Maintenance' }) {
  const [period, setPeriod] = useState({ mode: 'current', value: '', end: '' });
  const [yard, setYard] = useState('');
  const [print, setPrint] = useState(false);
  const dates = periodRange(period);
  const { data, error, loading, load } = useSpareResource(admin ? 'admin/reports' : 'yard/reports',
    { filters: { ...dates, ...(admin && { yard }) }, interval: 20000, version });

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xl font-bold text-white">{heading}</h2>
      <div className="flex gap-2"><button className={button} onClick={load}>Refresh report</button>
        <button className={button} disabled={!data} onClick={() => setPrint(true)}>Print report</button></div>
    </div>
    <div className={grid}>
      <PeriodFilter period={period} setPeriod={setPeriod} />
      {admin && <Field label="Yard" choices={[[ '', 'All yards'], ...yardChoices]} value={yard} onChange={setYard} />}
      {data && period.mode === 'month' && <Field label="Recorded months" choices={[[ '', 'Choose a recorded month'],
        ...data.months.map(month => [month, monthLabel(month)])]} value={data.months.includes(period.value) ? period.value : ''}
        onChange={value => value && setPeriod({ ...period, value })} />}
    </div>
    {error && <p role="alert" className="text-amber-200">{error}</p>}
    {loading && <p role="status">Loading report…</p>}
    {data && <>
      <p className="text-sm text-slate-300">{data.period.start || 'Beginning'} to {data.period.end || 'Present'} · Asia/Colombo</p>
      {admin && !yard && <Summary title="Combined yards" totals={data.combined} />}
      {Object.entries(data.yards).map(([yard, totals]) => <Summary key={yard} title={yards[yard]} totals={totals} />)}
      <p className="text-sm text-slate-400">Maintenance is allocated on positive profit by yard and month. Partial months show estimates. Refunds and stock losses are reported separately.</p>
      <Table headers={headings} rows={data.monthly.map(cells)} />
    </>}
    {print && data && <ChinaPrint title={heading} onClose={() => setPrint(false)}>
      <p>{data.period.start || 'Beginning'} to {data.period.end || 'Present'} · Asia/Colombo</p>
      <p>Revenue {lkr(data.combined.revenueMinor)} · COGS {lkr(data.combined.costMinor)} · Maintenance {lkr(data.combined.maintenanceMinor)} · Final profit {lkr(data.combined.finalMinor)}</p>
      <table className="w-full border-collapse text-sm"><thead><tr>{headings.map(label => <th key={label} className="border p-1">{label}</th>)}</tr></thead>
        <tbody>{data.monthly.map(row => <tr key={row.month + row.yard}>{cells(row).slice(1).map((value, index) =>
          <td key={index} className="border p-1">{value}</td>)}</tr>)}</tbody></table>
    </ChinaPrint>}
  </section>;
}
