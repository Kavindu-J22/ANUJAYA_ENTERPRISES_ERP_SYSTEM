import React, { useEffect, useRef } from 'react';
import { businessDay } from '../../../utils/chinaFinance';
import { amountField, button, control, grid, methods, money, primary } from './chinaOperationState';
import { formatLKR } from '../../../utils/formatters';
import { CompanyLogo } from '../../common/BrandAssets';

export function Field({ label, value, onChange, choices, multiline, ...props }) {
  const shared = { ...props, className: control, value: value ?? '', onChange: event => onChange(event.target.value) };
  return <label className="block min-w-0 text-xs font-semibold text-slate-300">
    <span className="mb-1 block">{label}</span>
    {choices ? <select {...shared}>{choices.map(option => {
      const [id, label] = Array.isArray(option) ? option : [option, option];
      return <option key={id} value={id}>{label}</option>;
    })}</select> : multiline ? <textarea {...shared} /> : <input {...shared} />}
  </label>;
}

export function PeriodFilter({ period, setPeriod }) {
  return <>
    <Field label="Reporting period" value={period.mode} choices={[
      ['current', 'Current month'], ['previous', 'Previous month'], ['month', 'Specific month and year'],
      ['currentYear', 'Current year'], ['year', 'Specific year'], ['custom', 'Custom date range'], ['all', 'All time']
    ]} onChange={mode => setPeriod({ mode, value: mode === 'month' ? businessDay().slice(0, 7) :
      mode === 'year' ? businessDay().slice(0, 4) : '', end: '' })} />
    {period.mode === 'month' && <Field label="Month and year" type="month" value={period.value} onChange={value => setPeriod({ ...period, value })} />}
    {period.mode === 'year' && <Field label="Year" type="number" min="1900" max="9999" value={period.value} onChange={value => setPeriod({ ...period, value })} />}
    {period.mode === 'custom' && <>
      <Field label="From" type="date" value={period.value} onChange={value => setPeriod({ ...period, value })} />
      <Field label="To" type="date" min={period.value} value={period.end} onChange={end => setPeriod({ ...period, end })} />
    </>}
  </>;
}

export function Metrics({ values }) {
  return <dl className="grid grid-cols-2 gap-2 md:grid-cols-4">{values.map(([label, value]) =>
    <div key={label} className="glass-card rounded-xl border border-carbon-800 p-3">
      <dt className="text-xs text-slate-400">{label}</dt>
      <dd className="mt-1 break-words font-bold text-white">{value}</dd>
    </div>)}</dl>;
}

export function Table({ headers, rows }) {
  return <div className="overflow-x-auto rounded-xl border border-carbon-800">
    <table className="w-full text-left text-sm">
      <thead className="bg-carbon-900 text-slate-300"><tr>{headers.map(header => <th key={header} className="p-3">{header}</th>)}</tr></thead>
      <tbody className="divide-y divide-carbon-800 text-slate-200">
        {rows.length ? rows.map(([key, ...cells]) => <tr key={key}>{cells.map((cell, index) => <td key={index} className="p-3">{cell}</td>)}</tr>) :
          <tr><td colSpan={headers.length} className="p-6 text-center text-slate-400">No matching records.</td></tr>}
      </tbody>
    </table>
  </div>;
}

export function Modal({ title, onClose, busy = false, submitLabel, onSubmit, error, children }) {
  const dialog = useRef(null);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    className="max-h-[90vh] w-[calc(100%-2rem)] max-w-4xl rounded-2xl border border-carbon-700 bg-carbon-900 p-5 text-slate-100 backdrop:bg-black/80">
    <div className="mb-4 flex items-center justify-between gap-3">
      <h3 className="text-lg font-bold">{title}</h3><button type="button" className={button} disabled={busy} onClick={onClose}>Close</button>
    </div>
    <form onSubmit={event => { event.preventDefault(); if (onSubmit && !busy) onSubmit(); }} className="space-y-4">
      {children}
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      {onSubmit && <button type="submit" className={primary} disabled={busy}>{busy ? 'Saving…' : submitLabel}</button>}
    </form>
  </dialog>;
}

export function PaymentFields({ form, update, unpaid, total, history = false }) {
  const empty = !history && (form.paymentStatus === unpaid || !form.paymentStatus);
  return <div className={grid}>
    {!history && <Field label="Payment status" required value={form.paymentStatus}
      choices={[[ '', 'Select payment status'], [unpaid, unpaid === 'CREDIT' ? 'Credit / Unpaid' : 'Unpaid'], ['PARTIAL', 'Partial'], ['PAID', 'Paid']]}
      onChange={value => update({ paymentStatus: value, paidAmountLkr: value === 'PAID' ? total : value === unpaid ? 0 : '',
        paymentDate: '', paymentMethod: '', paymentReference: '' })} />}
    {!empty && <>
      <Field label="Payment amount (LKR)" {...amountField}
        max={!history && form.paymentStatus === 'PARTIAL' ? (Math.round(total * 100) - 1) / 100 : total}
        readOnly={!history && form.paymentStatus === 'PAID'}
        value={!history && form.paymentStatus === 'PAID' ? total : form[history ? 'amountLkr' : 'paidAmountLkr']}
        onChange={value => update({ [history ? 'amountLkr' : 'paidAmountLkr']: value })} />
      <Field label="Payment method" required choices={['', ...methods]} value={form.paymentMethod} onChange={paymentMethod => update({ paymentMethod })} />
      <Field label="Payment date" type="date" required value={form.paymentDate} onChange={paymentDate => update({ paymentDate })} />
      <Field label="Transaction reference" value={form.paymentReference} onChange={paymentReference => update({ paymentReference })} />
    </>}
    {history && <Field label="Payment notes" value={form.notes} onChange={notes => update({ notes })} />}
    {!history && <p className="self-end text-sm text-slate-300">Outstanding {money(total - (form.paymentStatus === 'PAID' ? total : Number(form.paidAmountLkr || 0)))}</p>}
  </div>;
}

export function PaymentHistory({ rows }) {
  if (!rows?.length) return <p className="text-sm text-slate-400">No payments recorded.</p>;
  return <Table headers={['Payment date', 'Amount', 'Method', 'Reference', 'Notes']}
    rows={rows.map(row => [row.id, row.paymentDate, money(row.amountLkr), row.paymentMethod, row.paymentReference, row.notes])} />;
}

export function ChinaPrint({ title, onClose, children }) {
  return <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-50 overflow-y-auto bg-black/80 p-4">
    <div className="mx-auto max-w-5xl rounded-xl bg-white text-slate-900">
      <div className="no-print flex justify-end gap-2 bg-carbon-900 p-3">
        <button type="button" className={primary} onClick={() => window.print()}>Print A4 / Save as PDF</button>
        <button type="button" className={button} onClick={onClose}>Close preview</button>
      </div>
      <article id="printable-document" className="space-y-6 p-6 sm:p-10">
        <header className="flex items-center gap-4 border-b-2 border-slate-900 pb-4">
          <CompanyLogo className="h-14 w-14" />
          <div><h1 className="text-2xl font-black">ANUJAYA ENTERPRISES</h1><h2 className="font-bold">{title}</h2></div>
        </header>
        {children}
      </article>
    </div>
  </div>;
}

export function ProfitCards({ report, monthly, overall }) {
  return <Metrics values={[
    ['Sales revenue', formatLKR(report.revenue)], ['Cost of goods sold', formatLKR(report.cost)],
    ['Gross profit', formatLKR(report.grossProfit)], ['Operational expenses incurred', formatLKR(report.incurred)],
    ['Paid against period expenses', formatLKR(report.paid)], ['Outstanding on period expenses', formatLKR(report.outstanding)],
    ['Expense payments made in period', formatLKR(report.cashPaid)], ['Net profit after expenses', formatLKR(report.netProfit)],
    ['Profit margin', report.margin.toFixed(1) + '%'], ['Current month net profit', formatLKR(monthly.netProfit)],
    ['Overall net profit', formatLKR(overall.netProfit)], ['All-time operational expenses', formatLKR(overall.incurred)]
  ]} />;
}

