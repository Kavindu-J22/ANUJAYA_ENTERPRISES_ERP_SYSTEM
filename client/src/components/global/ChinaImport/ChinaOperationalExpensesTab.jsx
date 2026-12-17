import React, { useState } from 'react';
import { api } from '../../../services/api';
import { businessDay, businessProfit, csvCell, expenseTotals, inPeriod, reportingRange } from '../../../utils/chinaFinance';
import { Field, Modal, PaymentFields, PaymentHistory, PeriodFilter, ProfitCards, ChinaPrint, Table, Metrics } from './ChinaOperationControls';
import { amountField, button, grid, initialPeriod, money, paymentPayload, periodRange, primary, useChinaRecords } from './chinaOperationState';

const categories = ['Transport & Logistics', 'Loading & Unloading', 'Labour & Wages', 'Machine Installation',
  'Machine Assembly', 'Technician Charges', 'Food & Beverages', 'Fuel & Vehicle Expenses', 'Accommodation',
  'Warehouse Expenses', 'Maintenance & Repairs', 'Tools & Equipment', 'Electricity & Utilities',
  'Office & Administration', 'Other Operational Expenses'];
const allocations = [['SHARED', 'Shared'], ['GLOBAL', 'Global only'], ['ANUJAYA', 'Anujaya only'],
  ['CUSTOM', 'Custom verified allocation'], ['UNALLOCATED', 'Unallocated']];
const allocationLabel = scope => allocations.find(([key]) => key === scope)?.[1] || scope;
const fields = ['category', 'title', 'description', 'payee', 'costReference', 'notes', 'shipmentId', 'relatedOrderId', 'relatedMachineId',
  'expenseDate', 'amountLkr', 'allocationScope'];
const emptyFilters = { query: '', category: '', shipment: '', payment: '', scope: '', status: '' };

function ExpenseForm({ modal, shipments, machines, orders, busy, saveError, close, save }) {
  const { action, record } = modal;
  const [form, setForm] = useState(() => ({
    expenseDate: businessDay(), paymentStatus: 'UNPAID', paidAmountLkr: 0,
    ...(record && Object.fromEntries(fields.map(key => [key, record[key]]))),
    ...(record?.anujayaExpenseShare != null && { anujayaPercent: Number((record.anujayaExpenseShare * 100).toFixed(2)),
      globalPercent: Number((record.globalExpenseShare * 100).toFixed(2)) }),
    ...(action === 'pay' && { paymentDate: businessDay(), amountLkr: '', notes: '' })
  }));
  const update = changes => setForm(previous => ({ ...previous, ...changes }));
  const change = key => value => update({ [key]: value });
  const ratio = ['SHARED', 'CUSTOM'].includes(form.allocationScope);
  const editing = action === 'create' || action === 'edit';
  const title = { create: 'Add expense', edit: 'Edit expense', view: 'Expense details', pay: 'Record expense payment',
    void: 'Void expense', restore: 'Restore expense' }[action];

  function submit() {
    if (action === 'restore') return save({});
    if (action === 'void') return save({ reason: form.reason });
    if (action === 'pay') {
      const { amountLkr, paymentDate, paymentMethod, paymentReference, notes } = form;
      return save({ amountLkr, paymentDate, paymentMethod, paymentReference, notes });
    }
    const data = Object.fromEntries(fields.map(key => [key, form[key] ?? '']));
    if (ratio) {
      data.anujayaPercent = form.anujayaPercent;
      data.globalPercent = form.globalPercent;
    }
    return save(action === 'create' ? { ...data, ...paymentPayload(form, Number(form.amountLkr)) } : data);
  }

  return <Modal title={title} onClose={close} busy={busy} error={saveError} submitLabel={title}
    onSubmit={action === 'view' ? undefined : submit}>
    {record && <p className="break-all text-sm text-sky-300">{record.expenseNo}</p>}
    {editing && <>
      <div className={grid}>
        <Field label="Expense date" type="date" required value={form.expenseDate} onChange={change('expenseDate')} />
        <Field label="Expense category" required list="operating-categories" value={form.category} onChange={change('category')} />
        <datalist id="operating-categories">{categories.map(category => <option key={category} value={category} />)}</datalist>
        <Field label="Expense title" required value={form.title} onChange={change('title')} />
        <Field label="Payee or service provider" value={form.payee} onChange={change('payee')} />
        <Field label="Supplier document or cost reference" value={form.costReference} onChange={change('costReference')} />
        <Field label="Expense amount (LKR)" {...amountField} min={record?.paidAmountLkr || '0.01'} value={form.amountLkr} onChange={change('amountLkr')} />
        <Field label="Allocation" required choices={[[ '', 'Select allocation'], ...allocations]} value={form.allocationScope} onChange={change('allocationScope')} />
        {ratio && <>
          <Field label="Verified Anujaya percentage" required type="number" min="0" max="100" step="0.01" value={form.anujayaPercent} onChange={change('anujayaPercent')} />
          <Field label="Verified Global percentage" required type="number" min="0" max="100" step="0.01" value={form.globalPercent} onChange={change('globalPercent')} />
        </>}
        <Field label="Related shipment" choices={[[ '', 'General expense'], ...shipments.map(shipment => [shipment.id, shipment.shipmentNo])]} value={form.shipmentId} onChange={change('shipmentId')} />
        <Field label="Related machine" choices={[[ '', 'No machine'], ...machines.map(machine => [machine.id, machine.id + ' ' + machine.model])]} value={form.relatedMachineId} onChange={change('relatedMachineId')} />
        <Field label="Related order" choices={[[ '', 'No order'], ...orders.map(order => [order.id, order.orderNo])]} value={form.relatedOrderId} onChange={change('relatedOrderId')} />
        <Field label="Description" multiline value={form.description} onChange={change('description')} />
        <Field label="Notes" multiline value={form.notes} onChange={change('notes')} />
      </div>
      {action === 'create' ? <PaymentFields form={form} update={update} unpaid="UNPAID" total={Number(form.amountLkr || 0)} /> :
        <><p className="text-sm">Paid {money(record.paidAmountLkr)} · Outstanding {money(Number(form.amountLkr) - record.paidAmountLkr)}</p>
          <PaymentHistory rows={record.paymentHistory} /></>}
    </>}
    {action === 'pay' && <>
      <p>Outstanding {money(record.outstandingAmountLkr)}</p>
      <PaymentFields form={form} update={update} total={record.outstandingAmountLkr} history />
    </>}
    {action === 'void' && <>
      <p>Voiding removes the incurred expense from profit. Recorded payments remain in cash outflow history.</p>
      <Field label="Void reason" multiline required value={form.reason} onChange={change('reason')} />
    </>}
    {action === 'restore' && <p>Restore this expense to accrued profit and liability reporting.</p>}
    {action === 'view' && <>
      <dl className={grid}>{[
        ['Title', record.title], ['Date', record.expenseDate], ['Status', record.status], ['Category', record.category],
        ['Payee', record.payee], ['Cost reference', record.costReference], ['Description', record.description], ['Amount', money(record.amountLkr)], ['Paid', money(record.paidAmountLkr)],
        ['Outstanding before any void', money(record.outstandingAmountLkr)], ['Payment status', record.paymentStatus],
        ['Allocation', allocationLabel(record.allocationScope)], ['Anujaya share', money(record.anujayaExpenseLkr)],
        ['Global share', money(record.globalExpenseLkr)], ['Shipment', record.shipmentId], ['Related machine', record.relatedMachineId],
        ['Related order', record.relatedOrderId], ['Created by', record.createdBy], ['Created', record.createdAt], ['Updated', record.updatedAt],
        ['Void reason', record.voidReason], ['Notes', record.notes]
      ].filter(([, value]) => value).map(([label, value]) => <div key={label}><dt className="text-xs text-slate-400">{label}</dt><dd className="break-words">{value}</dd></div>)}</dl>
      <PaymentHistory rows={record.paymentHistory} />
    </>}
  </Modal>;
}

const reportHeaders = ['Reference', 'Date', 'Category', 'Title / description', 'Payee', 'Total (LKR)', 'Paid (LKR)', 'Outstanding (LKR)', 'Allocation', 'Status'];
const reportRow = expense => [expense.expenseNo, expense.expenseDate, expense.category,
  [expense.title, expense.description].filter(Boolean).join(' — '), expense.payee,
  expense.amountLkr, expense.paidAmountLkr, expense.status === 'ACTIVE' ? expense.outstandingAmountLkr : 0,
  allocationLabel(expense.allocationScope), expense.status];

export function ChinaOperationalExpensesTab({ shipments, machines, sales, rate, addToast, refresh, readOnly }) {
  const records = useChinaRecords('expenses', addToast, refresh, readOnly);
  const [filters, setFilters] = useState(emptyFilters);
  const [period, setPeriod] = useState(initialPeriod);
  const [print, setPrint] = useState(false);
  const [orders, setOrders] = useState([]);
  const dates = periodRange(period);
  const periodLabel = dates.start || dates.end ? `${dates.start || 'Beginning'} to ${dates.end || 'Present'}` : 'All time';
  const selected = records.records.filter(row => {
    const term = filters.query.toLowerCase().trim();
    return inPeriod(row.expenseDate, dates) &&
      (!term || [row.expenseNo, row.title, row.description, row.payee, row.category, row.costReference].some(value => value?.toLowerCase().includes(term))) &&
      (!filters.category || row.category === filters.category) && (!filters.payment || row.paymentStatus === filters.payment) &&
      (!filters.shipment || (filters.shipment === 'general' ? !row.shipmentId : filters.shipment === row.shipmentId)) &&
      (!filters.scope || row.allocationScope === filters.scope) && (!filters.status || row.status === filters.status);
  });
  const totals = expenseTotals(selected, dates);
  const report = businessProfit(sales, machines, rate, records.records, dates);
  const monthly = businessProfit(sales, machines, rate, records.records, reportingRange('current'));
  const overall = businessProfit(sales, machines, rate, records.records);

  function exportCSV() {
    const file = new Blob(['\ufeff' + [reportHeaders, ...selected.map(reportRow)].map(row => row.map(csvCell).join(',')).join('\r\n')],
      { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = `anujaya-expenses-${dates.start || 'all'}-${dates.end || 'time'}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function open(action, row) {
    records.open(action, row);
    if (action === 'create' || action === 'edit') {
      const result = await api.getChinaCustomerOrders();
      if (result.success) setOrders(result.data);
    }
  }

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-bold text-white">Operational Expenses</h2>
      <div className="flex flex-wrap gap-2">
        <button className={button} onClick={records.load}>Refresh</button>
        <button className={button} disabled={records.loading} onClick={() => setPrint(true)}>Print report</button>
        <button className={button} disabled={records.loading} onClick={exportCSV}>Export CSV</button>
        <button className={primary} disabled={readOnly} onClick={() => open('create')}>Add expense</button>
      </div>
    </div>
    <div className={grid}>
      <PeriodFilter period={period} setPeriod={setPeriod} />
      <Field label="Search expenses" value={filters.query} onChange={query => setFilters({ ...filters, query })} />
      <Field label="Category" choices={[[ '', 'All categories'], ...Array.from(new Set([...categories, ...records.records.map(row => row.category)])).sort()]} value={filters.category} onChange={category => setFilters({ ...filters, category })} />
      <Field label="Shipment" choices={[[ '', 'All shipments'], ['general', 'General expenses'], ...shipments.map(s => [s.id, s.shipmentNo])]} value={filters.shipment} onChange={shipment => setFilters({ ...filters, shipment })} />
      <Field label="Payment status" choices={[[ '', 'All payment statuses'], 'PAID', 'PARTIAL', 'UNPAID']} value={filters.payment} onChange={payment => setFilters({ ...filters, payment })} />
      <Field label="Allocation" choices={[[ '', 'All allocations'], ...allocations]} value={filters.scope} onChange={scope => setFilters({ ...filters, scope })} />
      <Field label="Expense status" choices={[[ '', 'All statuses'], 'ACTIVE', 'VOID']} value={filters.status} onChange={status => setFilters({ ...filters, status })} />
    </div>
    <button className={button} onClick={() => { setFilters(emptyFilters); setPeriod({ ...initialPeriod, mode: 'all' }); }}>Clear filters</button>
    {records.error && <p role="alert" className="text-rose-300">{records.error}</p>}
    {records.loading ? <p role="status">Loading expenses…</p> : <>
      <h3 className="font-bold text-white">Business profit · {periodLabel}</h3>
      <p className="text-sm text-slate-400">Profit uses all active expenses incurred in the reporting period. Cash outflow uses actual payment dates. Category and shipment filters apply to the records below.</p>
      <ProfitCards report={report} monthly={monthly} overall={overall} />
      <Metrics values={[[ 'Filtered incurred expenses', money(totals.incurred)], ['Filtered outstanding', money(totals.outstanding)],
        ['Unallocated business expenses in period', money(report.unallocated)]]} />
      <Table headers={[...reportHeaders, 'Actions']} rows={selected.map(row => [row.id,
        ...reportRow(row).map((cell, index) => [5, 6, 7].includes(index) ? money(cell) : cell),
        <div key="actions" className="flex flex-wrap gap-1">
          <button className={button} onClick={() => open('view', row)}>View</button>
          {row.status === 'ACTIVE' ? <>
            <button className={button} disabled={readOnly} onClick={() => open('edit', row)}>Edit</button>
            {row.outstandingAmountLkr > 0 && <button className={button} disabled={readOnly} onClick={() => open('pay', row)}>Record payment</button>}
            <button className={button} disabled={readOnly} onClick={() => open('void', row)}>Void</button>
          </> : <button className={button} disabled={readOnly} onClick={() => open('restore', row)}>Restore</button>}
        </div>])} />
    </>}
    {records.modal && <ExpenseForm key={records.modal.action + records.modal.record?.id} {...records} shipments={shipments} machines={machines} orders={orders} />}
    {print && <ChinaPrint title="Operational expense report" onClose={() => setPrint(false)}>
      <p>Reporting period {periodLabel} · Generated {businessDay()}</p>
      <p>Filtered active expenses {money(totals.incurred)} · Paid {money(totals.paid)} · Outstanding {money(totals.outstanding)}</p>
      <p>Period gross profit {money(report.grossProfit)} · All period operating expenses {money(report.incurred)} · Net profit {money(report.netProfit)}</p>
      <table className="w-full table-fixed border-collapse text-xs">
        <thead><tr>{reportHeaders.map(header => <th key={header} className="border p-1 text-left">{header}</th>)}</tr></thead>
        <tbody>{selected.map(row => <tr key={row.id}>{reportRow(row).map((value, index) => <td key={index} className="break-words border p-1">{value}</td>)}</tr>)}</tbody>
      </table>
      <dl>{totals.categories.map(([category, amount]) => <div key={category} className="flex justify-between">
        <dt>{category}</dt><dd>{money(amount)}</dd></div>)}</dl>
    </ChinaPrint>}
  </section>;
}

