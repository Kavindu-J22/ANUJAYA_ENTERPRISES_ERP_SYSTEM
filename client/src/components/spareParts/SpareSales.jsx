import React, { useRef, useState } from 'react';
import { spareApi } from '../../services/api';
import { Field, Modal, PeriodFilter, Table } from '../global/ChinaImport/ChinaOperationControls';
import { button, grid, periodRange } from '../global/ChinaImport/chinaOperationState';
import { amountInput, displayDate, lkr, paymentMethods, qtyInput, today, useSpareResource, yardChoices, yards } from './sparePartsUi';
import { SpareBill } from './SpareBill';

const refundDefaults = () => ({ amount: '', date: today(), method: 'Cash', reference: '' });

function RefundFields({ form, setForm, limit }) {
  const set = key => value => setForm({ ...form, [key]: value });
  return <div className={grid}>
    <Field label="Actual refund (LKR)" {...amountInput} min="0.01" max={limit / 100} value={form.amount} onChange={set('amount')} />
    <Field label="Refund date" type="date" required value={form.date} onChange={set('date')} />
    <Field label="Refund method" choices={paymentMethods} value={form.method} onChange={set('method')} />
    <Field label="Refund reference" value={form.reference} onChange={set('reference')} />
  </div>;
}

function CorrectionForm({ sale, correction, type, busy, error, close, save }) {
  const [values, setValues] = useState(() => Object.fromEntries(sale.lines.map(line =>
    [line.id, { quantity: type === 'VOID' ? line.quantity : 0, sellable: false }])));
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(today);
  const [refund, setRefund] = useState(refundDefaults);
  const [includeRefund, setIncludeRefund] = useState(false);
  const lines = Object.entries(values).filter(([, row]) => Number(row.quantity) > 0)
    .map(([lineId, values]) => ({ lineId, ...values }));
  const total = lines.reduce((sum, row) => sum + Number(row.quantity) * sale.lines.find(line => line.id === row.lineId).unitPriceMinor, 0);
  const refundOnly = Boolean(correction);
  const title = refundOnly ? 'Record actual refund' : type === 'VOID' ? 'Void entire sale' : 'Record returned items';

  function submit() {
    save(refundOnly ? { ...refund, revision: correction.revision } :
      { type, revision: sale.revision, reason, date, lines, ...(includeRefund && { refund }) });
  }

  return <Modal title={title} submitLabel={title} busy={busy} error={error} onClose={close} onSubmit={submit}>
    <p>{sale.billNo} · {yards[sale.yard]}</p>
    {refundOnly ? <RefundFields form={refund} setForm={setRefund} limit={correction.revenueMinor - correction.refundedMinor} /> : <>
      <Field label="Correction date" type="date" min={sale.date} max={today()} required value={date} onChange={setDate} />
      <Field label="Correction reason" multiline required value={reason} onChange={setReason} />
      {sale.lines.filter(line => line.returnedQuantity < line.quantity).map(line => {
        const value = values[line.id];
        const change = update => setValues(previous => ({ ...previous, [line.id]: { ...previous[line.id], ...update } }));
        return <div key={line.id} className="grid items-end gap-2 rounded-lg border border-carbon-700 p-3 sm:grid-cols-3">
          <div>{line.name} · {line.quantity - line.returnedQuantity} remaining</div>
          <Field label={'Return quantity for ' + line.name} {...qtyInput} max={line.quantity - line.returnedQuantity}
            readOnly={type === 'VOID'} value={value.quantity} onChange={quantity => change({ quantity })} />
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={value.sellable}
            onChange={event => change({ sellable: event.target.checked })} /> Verified sellable return</label>
        </div>;
      })}
      <p>Accounting reversal {lkr(total)}. Only units marked verified sellable return to inventory.</p>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={includeRefund}
        onChange={event => setIncludeRefund(event.target.checked)} /> Record money actually refunded</label>
      {includeRefund && <RefundFields form={refund} setForm={setRefund} limit={total} />}
    </>}
  </Modal>;
}

export function SpareSales({ admin, readOnly, version, refresh }) {
  const [period, setPeriod] = useState({ mode: 'all', value: '', end: '' });
  const [filters, setFilters] = useState({ search: '', status: '', paymentMethod: '', yard: '', page: 0 });
  const [detail, setDetail] = useState(null);
  const [action, setAction] = useState(null);
  const [bill, setBill] = useState(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const base = admin ? 'admin' : 'yard';
  const dates = period.mode === 'today' ? { start: today(), end: today() } : periodRange(period);
  const { yard, ...commonFilters } = filters;
  const resource = useSpareResource(base + '/sales', { filters: { ...commonFilters, ...dates, ...(admin && { yard }) }, interval: 20000, version });
  const setFilter = key => value => setFilters(previous => ({ ...previous, [key]: value, page: 0 }));
  const changePeriod = value => { setPeriod(value); setFilters(previous => ({ ...previous, page: 0 })); };

  async function read(id, print = false) {
    setMessage('');
    const response = await spareApi.request(base + '/sales/' + id + (print ? '/bill' : ''));
    if (!response.success) { setMessage(response.error); return; }
    if (print) setBill(response.data);
    else setDetail(admin ? response.data : { sale: response.data, corrections: [] });
  }

  async function save(body) {
    if (!admin || readOnly || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const route = action.correction ? 'admin/returns/' + action.correction.id + '/refunds' :
        'admin/sales/' + detail.sale.id + '/returns';
      const response = await spareApi.request(route, { method: 'POST', body });
      if (!response.success) { setError(response.error); return; }
      setAction(null);
      setMessage('Correction saved.');
      await Promise.all([read(detail.sale.id), resource.load(), refresh()]);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const rows = resource.data?.rows || [];
  const sale = detail?.sale;
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xl font-bold">Sales History</h2>
      <div className="flex gap-2"><button className={button} onClick={() => changePeriod({ mode: 'today', value: '', end: '' })}>Today’s sales</button>
        <button className={button} onClick={resource.load}>Refresh sales</button></div>
    </div>
    <div className={grid}>
      <PeriodFilter period={period.mode === 'today' ? { mode: 'custom', value: today(), end: today() } : period} setPeriod={changePeriod} />
      {admin && <Field label="Selling yard" value={yard} choices={[[ '', 'All yards'], ...yardChoices]} onChange={setFilter('yard')} />}
      <Field label="Search bill or customer" value={filters.search} onChange={setFilter('search')} />
      <Field label="Sale status" choices={[[ '', 'All statuses'], 'COMPLETED', 'PARTIAL_RETURN', 'RETURNED', 'VOID']} value={filters.status} onChange={setFilter('status')} />
      <Field label="Payment method" choices={[[ '', 'All methods'], ...paymentMethods]} value={filters.paymentMethod} onChange={setFilter('paymentMethod')} />
    </div>
    {(message || resource.error) && <p role="status" className="text-amber-200">{message || resource.error}</p>}
    {resource.data && <p className="text-sm text-slate-300">Original bill value {lkr(resource.data.originalMinor)} · Actual refunds {lkr(resource.data.refundedMinor)}</p>}
    {resource.loading ? <p>Loading sales…</p> : <Table headers={['Bill', 'Date', 'Yard', 'Customer', 'Units', 'Original total', 'Method', 'Status', 'Actions']}
      rows={rows.map(sale => [sale.id, sale.billNo, sale.date, yards[sale.yard], sale.customer?.name || 'Walk-in Customer', sale.quantity,
        lkr(sale.revenueMinor), sale.paymentMethod, sale.status.replaceAll('_', ' '),
        <div key="actions" className="flex gap-1"><button className={button} onClick={() => read(sale.id)}>View sale</button>
          <button className={button} onClick={() => read(sale.id, true)}>Reprint bill</button></div>])} />}
    {resource.data?.total > 0 && <div className="flex items-center gap-2">
      <button className={button} disabled={!filters.page} onClick={() => setFilters({ ...filters, page: filters.page - 1 })}>Previous</button>
      <span className="text-xs text-slate-300">{resource.data.total} matching bills · Page {filters.page + 1}</span>
      <button className={button} disabled={(filters.page + 1) * 50 >= resource.data.total}
        onClick={() => setFilters({ ...filters, page: filters.page + 1 })}>Next</button>
    </div>}
    {sale && !action && <Modal title="Sale details" onClose={() => setDetail(null)}>
      <p>{sale.billNo} · {displayDate(sale.createdAt)} · {sale.status.replaceAll('_', ' ')}</p>
      <Table headers={['SKU', 'Item', 'Quantity', 'Returned', 'Price', 'Revenue', 'Frozen cost']}
        rows={sale.lines.map(line => [line.id, line.sku, line.name, line.quantity, line.returnedQuantity, lkr(line.unitPriceMinor),
          lkr(line.revenueMinor), lkr(line.costMinor)])} />
      <p>Original total {lkr(sale.revenueMinor)} · Actual refunds {lkr(sale.refundedMinor)}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} onClick={() => { setDetail(null); read(sale.id, true); }}>Reprint bill</button>
        {admin && ['COMPLETED', 'PARTIAL_RETURN'].includes(sale.status) && <>
          <button type="button" className={button} disabled={readOnly} onClick={() => { setError(''); setAction({ type: 'RETURN' }); }}>Record return</button>
          {sale.status === 'COMPLETED' && <button type="button" className={button} disabled={readOnly}
            onClick={() => { setError(''); setAction({ type: 'VOID' }); }}>Void sale</button>}
        </>}
      </div>
      {detail.corrections.map(correction => <div key={correction.id} className="space-y-1 rounded-lg border border-carbon-700 p-3">
        <p>{correction.type} · {correction.date} · {correction.reason}</p>
        <p>Reversal {lkr(correction.revenueMinor)} · Refunded {lkr(correction.refundedMinor)}</p>
        {correction.refunds.map(refund => <p key={refund.id} className="text-xs">{refund.date} · {lkr(refund.amountMinor)} · {refund.method} {refund.reference}</p>)}
        {correction.refundedMinor < correction.revenueMinor && <button type="button" className={button} disabled={readOnly}
          onClick={() => { setError(''); setAction({ correction }); }}>Record actual refund</button>}
      </div>)}
    </Modal>}
    {action && sale && <CorrectionForm sale={sale} {...action} busy={busy} error={error} close={() => setAction(null)} save={save} />}
    {bill && <SpareBill bill={bill} onClose={() => setBill(null)} />}
  </section>;
}
