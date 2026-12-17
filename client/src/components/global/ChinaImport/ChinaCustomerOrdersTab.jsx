import React, { useEffect, useState } from 'react';
import { api } from '../../../services/api';
import { businessDay, inPeriod } from '../../../utils/chinaFinance';
import { globalStockRows } from '../../../utils/inventory';
import { Field, Modal, PaymentFields, PaymentHistory, PeriodFilter, ChinaPrint, Table, Metrics } from './ChinaOperationControls';
import { amountField, button, grid, initialPeriod, money, paymentPayload, periodRange, primary, useChinaRecords } from './chinaOperationState';

const customerFields = { name: 'Customer name', businessName: 'Business name', contactPerson: 'Contact person',
  phone: 'Phone number', email: 'Email', billingAddress: 'Billing address', deliveryAddress: 'Delivery address',
  region: 'Region', customerReference: 'Purchase order / customer reference' };
const lineFields = ['id', 'machineId', 'qty', 'unitPrice', 'serialNumbers', 'warranty'];
const newLine = () => ({ key: crypto.randomUUID(), machineId: '', qty: '1', unitPrice: '', serialNumbers: '', warranty: '' });
const pendingNotice = 'Pending orders do not deduct or reserve warehouse stock. Stock availability will be verified during approval.';
const pageSize = 25;

export function ChinaOrderInvoice({ order, onClose, company }) {
  const customer = order.customerSnapshot;
  const title = order.invoiceNo ? 'COMMERCIAL INVOICE' : 'CUSTOMER ORDER CONFIRMATION';
  const info = company?.companyInfo;
  const bank = company?.bankInfo;
  return <ChinaPrint title={title} onClose={onClose}>
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <p>{info?.addressEn || 'Kosgama Central Yard'}</p>
        <p>{info?.hotline || '077 412 7702'} · {info?.email || 'anujayaenterprises.info@gmail.com'}</p>
        {info?.regNo && <p>Business registration {info.regNo}</p>}
      </div>
      <div className="break-words">
        <strong>{order.invoiceNo || order.orderNo}</strong>
        {order.invoiceNo && <p>Invoice date {order.saleDate} · Revision {order.invoiceRevision}</p>}
        <p>Order {order.orderNo} · {order.orderDate}</p>
        {order.approvalDate && <p>Approval date {order.approvalDate}</p>}
        <p className="font-bold">{order.orderStatus === 'PENDING' ? 'PENDING APPROVAL' : order.orderStatus}</p>
      </div>
    </div>
    <div className="grid gap-4 sm:grid-cols-2">
      <div><h3 className="font-bold">Bill to</h3>
        <p>{customer.name}{customer.businessName && ' · ' + customer.businessName}</p>
        <p>{[customer.contactPerson, customer.phone, customer.email].filter(Boolean).join(' · ')}</p>
        <p>{customer.billingAddress}</p><p>{customer.region}</p>
        {customer.customerReference && <p>Customer reference {customer.customerReference}</p>}
      </div>
      <div><h3 className="font-bold">Delivery</h3>
        <p>{customer.deliveryAddress}</p>
        {order.expectedDeliveryDate && <p>Expected delivery {order.expectedDeliveryDate}</p>}
        {order.dispatchDate && <p>Dispatch date {order.dispatchDate}</p>}
        <p>{order.deliveryInstructions}</p>
      </div>
    </div>
    <table className="w-full border-collapse text-sm">
      <thead className="bg-slate-100"><tr>{['Machine / SKU', 'Qty', 'Unit price', 'Line total'].map(label =>
        <th key={label} className="border border-slate-300 p-2 text-left">{label}</th>)}</tr></thead>
      <tbody>{order.items.map((item, index) => <tr key={index}>
        <td className="border border-slate-300 p-2">
          <strong>{item.brand} {item.model}</strong> ({item.machineId})
          <div>{item.description}</div>{item.serialNumbers && <div>Serials {item.serialNumbers}</div>}{item.warranty && <div>Warranty {item.warranty}</div>}
        </td>
        <td className="border border-slate-300 p-2">{item.qty}</td>
        <td className="border border-slate-300 p-2">{money(item.unitPrice)}</td>
        <td className="border border-slate-300 p-2">{money(item.lineTotalLkr)}</td>
      </tr>)}</tbody>
    </table>
    <div className="break-inside-avoid grid gap-4 sm:grid-cols-2">
      <div className="whitespace-pre-wrap">{order.notes}</div>
      <dl>{[['Total quantity', order.totalQuantity], ['Subtotal', money(order.totalAmountLkr)],
        ['Grand total', money(order.totalAmountLkr)],
        ...(order.invoiceNo ? [['Paid', money(order.paidAmountLkr)], ['Outstanding', money(order.outstandingAmountLkr)]] : [])
      ].map(([label, value]) => <div className="flex justify-between gap-2 border-b py-1 font-bold" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </div>
    {order.invoiceNo && <div className="break-inside-avoid grid gap-4 sm:grid-cols-2">
      <div><h3 className="font-bold">Payment</h3>
        <p>{order.paymentStatus} · {order.paymentMethod}</p>
        <p>{[order.paymentDate, order.paymentReference].filter(Boolean).join(' · ')}</p>
        <p>{order.paymentTerms}</p>{order.creditDueDate && <p>Credit due date {order.creditDueDate}</p>}
      </div>
      {bank?.accountNo && <div><h3 className="font-bold">Bank details</h3>
        <p>{bank.bankNameEn} · {bank.branchEn}</p><p>{bank.accountName} · {bank.accountNo}</p></div>}
    </div>}
    {order.invoiceNo && <div className="break-inside-avoid grid grid-cols-2 gap-10 pt-10 text-sm">
      <p className="border-t pt-1">Authorized signature</p><p className="border-t pt-1">Customer acknowledgement</p>
    </div>}
  </ChinaPrint>;
}

function OrderForm({ modal, stock, clients, busy, saveError, close, save, onPrint }) {
  const { action, record } = modal;
  const [form, setForm] = useState(() => ({
    orderDate: record?.orderDate || businessDay(), approvalDate: businessDay(), saleDate: businessDay(),
    dispatchDate: record?.dispatchDate || '', expectedDeliveryDate: record?.expectedDeliveryDate || '',
    deliveryInstructions: record?.deliveryInstructions || '', notes: action === 'pay' ? '' : record?.notes || '',
    customerId: record?.customerId || '', customerSnapshot: record?.customerSnapshot || {},
    items: record?.items?.map(item => ({ ...item, key: item.id })) || [newLine()],
    ...(action === 'pay' && { paymentDate: businessDay() })
  }));
  const update = changes => setForm(previous => ({ ...previous, ...changes }));
  const change = key => value => update({ [key]: value });
  const editing = ['create', 'edit', 'revise'].includes(action);
  const total = form.items.reduce((sum, line) => sum + Math.round(Number(line.unitPrice || 0) * 100) * Number(line.qty || 0), 0) / 100;
  const counts = new Map();
  for (const item of form.items) counts.set(item.machineId, (counts.get(item.machineId) || 0) + Number(item.qty || 0));
  const previous = new Map();
  if (action === 'revise') for (const line of record.items) previous.set(line.machineId, (previous.get(line.machineId) || 0) + line.qty);
  const oversold = [...counts].filter(([id, qty]) => id && qty > (stock.find(machine => machine.id === id)?.availableStock || 0) + (previous.get(id) || 0));
  const title = { create: 'New customer order', edit: 'Edit pending order', revise: 'Revise approved order', approve: 'Approve order',
    view: 'Customer order details', pay: 'Record order payment', delete: 'Delete pending order', cancel: 'Cancel order' }[action];
  const lockedLines = action === 'revise' && Boolean(record.dispatchDate);

  function setCustomer(customerId) {
    const client = clients.find(client => client.id === customerId);
    update({ customerId, ...(client && { customerSnapshot: { ...form.customerSnapshot, name: client.name,
      contactPerson: client.contactPerson, phone: client.phone, email: client.email, billingAddress: client.address, region: client.region } }) });
  }

  function updateLine(key, changes) {
    update({ items: form.items.map(item => item.key === key ? { ...item, ...changes } : item) });
  }

  function submit() {
    if (editing) {
      const { orderDate, customerId, customerSnapshot, items, expectedDeliveryDate, deliveryInstructions, notes, dispatchDate } = form;
      return save({ orderDate, customerId, customerSnapshot, expectedDeliveryDate, deliveryInstructions, notes,
        items: items.map(item => Object.fromEntries(lineFields.map(key => [key, item[key]]))), ...(action === 'revise' && { dispatchDate }) });
    }
    if (action === 'approve') {
      const { approvalDate, saleDate, dispatchDate, creditDueDate, paymentTerms, approvalNotes } = form;
      const warranties = form.items.map(({ id, warranty }) => ({ id, warranty }));
      return save({ approvalDate, saleDate, dispatchDate, creditDueDate, paymentTerms, approvalNotes,
        warranties, ...paymentPayload(form, total) });
    }
    if (action === 'pay') {
      const { amountLkr, paymentDate, paymentMethod, paymentReference, notes } = form;
      return save({ amountLkr, paymentDate, paymentMethod, paymentReference, notes });
    }
    return save({ reason: form.reason });
  }

  return <Modal title={title} onClose={close} busy={busy} error={saveError} submitLabel={title}
    onSubmit={action === 'view' || (action === 'approve' && oversold.length) ? undefined : submit}>
    {record && <p className="break-all text-sm text-sky-300">{record.orderNo} · {record.orderStatus}</p>}
    {(action === 'create' || record?.orderStatus === 'PENDING') && <p className="text-sm text-slate-300">{pendingNotice}</p>}
    {editing && <>
      <div className={grid}>
        <Field label="Customer directory" choices={[[ '', 'Enter customer details manually'], ...clients.map(client => [client.id, client.name])]} value={form.customerId} onChange={setCustomer} />
        {Object.entries(customerFields).map(([key, label]) => <Field key={key} label={label} required={key === 'name'}
          type={key === 'email' ? 'email' : key === 'phone' ? 'tel' : 'text'} value={form.customerSnapshot[key]}
          onChange={value => update({ customerSnapshot: { ...form.customerSnapshot, [key]: value } })} />)}
        <Field label="Order date" type="date" required readOnly={action === 'revise'} value={form.orderDate} onChange={change('orderDate')} />
        <Field label="Expected delivery date" type="date" min={form.orderDate} value={form.expectedDeliveryDate} onChange={change('expectedDeliveryDate')} />
        <Field label="Delivery instructions" multiline value={form.deliveryInstructions} onChange={change('deliveryInstructions')} />
        <Field label="Order notes" multiline value={form.notes} onChange={change('notes')} />
        {action === 'revise' && <Field label="Actual dispatch date" type="date" readOnly={lockedLines} min={record.saleDate} value={form.dispatchDate} onChange={change('dispatchDate')} />}
      </div>
      <fieldset className="space-y-3"><legend className="font-bold">Machine lines</legend>
        {form.items.map((item, index) => {
          const machine = stock.find(row => row.id === item.machineId);
          return <div key={item.key} className="space-y-2 rounded-xl border border-carbon-700 p-3">
            <div className={grid}>
              <Field label={`Machine SKU (line ${index + 1})`} required disabled={lockedLines} choices={[[ '', 'Select machine'],
                ...stock.map(row => [row.id, `${row.id} · ${row.brand} ${row.model} · ${row.availableStock} available`])]}
                value={item.machineId} onChange={machineId => { const selected = stock.find(row => row.id === machineId);
                  updateLine(item.key, { machineId, unitPrice: selected?.retailPrice || selected?.wholesalePrice || '' }); }} />
              <Field label="Quantity" type="number" min="1" step="1" required readOnly={lockedLines} value={item.qty} onChange={qty => updateLine(item.key, { qty })} />
              <Field label="Unit selling price (LKR)" {...amountField} readOnly={lockedLines} value={item.unitPrice} onChange={unitPrice => updateLine(item.key, { unitPrice })} />
              <Field label="Serial numbers" readOnly={lockedLines} value={item.serialNumbers} onChange={serialNumbers => updateLine(item.key, { serialNumbers })} />
              <Field label="Warranty" value={item.warranty} onChange={warranty => updateLine(item.key, { warranty })} />
              <div className="self-end text-sm">{machine?.name} · Line total {money(Number(item.qty) * Number(item.unitPrice))}</div>
            </div>
            {!lockedLines && form.items.length > 1 && <button type="button" className={button}
              onClick={() => update({ items: form.items.filter(line => line.key !== item.key) })}>Remove line {index + 1}</button>}
          </div>;
        })}
        {!lockedLines && <button type="button" className={button} disabled={form.items.length >= 200}
          onClick={() => update({ items: [...form.items, newLine()] })}>Add machine line</button>}
      </fieldset>
    </>}
    {['view', 'approve'].includes(action) && <>
      <p className="text-sm">{[record.customerSnapshot.name, record.customerSnapshot.businessName, record.customerSnapshot.phone,
        record.customerSnapshot.billingAddress].filter(Boolean).join(' · ')}</p>
      <Table headers={['Machine', 'Requested', 'Available', 'Unit price', 'Line total']} rows={record.items.map(item => [
        item.id, `${item.machineId} · ${item.brand} ${item.model}`, item.qty,
        stock.find(machine => machine.id === item.machineId)?.availableStock ?? 0, money(item.unitPrice), money(item.lineTotalLkr)
      ])} />
    </>}
    {(editing || ['view', 'approve'].includes(action)) && <p className="font-bold">
      {form.items.reduce((sum, item) => sum + Number(item.qty || 0), 0)} units · Total {money(total)}
    </p>}
    {(editing || action === 'approve') && oversold.length > 0 && <p role="alert" className="text-amber-300">
      Insufficient availability for {oversold.map(([id]) => id).join(', ')}.
    </p>}
    {action === 'approve' && <>
      <div className={grid}>
        {Object.entries({ approvalDate: 'Approval date', saleDate: 'Sale transaction date', dispatchDate: 'Actual dispatch date',
          creditDueDate: 'Credit due date', paymentTerms: 'Payment terms', approvalNotes: 'Approval notes' }).map(([key, label]) =>
          <Field key={key} label={label} type={key.endsWith('Date') ? 'date' : 'text'} required={['saleDate', 'approvalDate'].includes(key)}
            value={form[key]} onChange={change(key)} />)}
      </div>
      <div className={grid}>
        {form.items.map((item, index) =>
          <Field key={item.key} label={`Warranty (line ${index + 1}, ${item.machineId})`} value={item.warranty}
            onChange={warranty => updateLine(item.key, { warranty })} />)}
      </div>
      <PaymentFields form={form} update={update} total={total} unpaid="CREDIT" />
    </>}
    {action === 'pay' && <>
      <p>Outstanding {money(record.outstandingAmountLkr)}</p>
      <PaymentFields form={form} update={update} total={record.outstandingAmountLkr} history />
    </>}
    {['cancel', 'delete'].includes(action) && <>
      <p>{action === 'delete' ? 'Archive this pending order.' : 'Cancel this order and reverse any eligible sale lines.'}</p>
      {action === 'cancel' && (record.dispatchDate || record.paidAmountLkr > 0) &&
        <p className="text-amber-300">A verified physical return or financial reversal is required before this order can be cancelled.</p>}
      <Field label={action === 'delete' ? 'Deletion reason' : 'Cancellation reason'} multiline required value={form.reason} onChange={change('reason')} />
    </>}
    {action === 'view' && <>
      {record.invoiceNo && <p>Invoice {record.invoiceNo} · {record.paymentStatus} · Outstanding {money(record.outstandingAmountLkr)}</p>}
      <PaymentHistory rows={record.paymentHistory} />
      <button className={button} type="button" onClick={() => { close(); onPrint(record); }}>Preview {record.invoiceNo ? 'invoice' : 'order'}</button>
    </>}
  </Modal>;
}

export function ChinaCustomerOrdersTab({ machines, sales, clients, addToast, refresh, readOnly, company, initialOrderId, onOrderViewed }) {
  const records = useChinaRecords('orders', addToast, refresh, readOnly);
  const { open } = records;
  const [period, setPeriod] = useState({ ...initialPeriod, mode: 'all' });
  const [filters, setFilters] = useState({ search: '', status: '', customer: '' });
  const [page, setPage] = useState(0);
  const [document, setDocument] = useState(null);
  const [approvalStock, setApprovalStock] = useState(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (!initialOrderId) return;
    let current = true;
    api.getChinaCustomerOrder(initialOrderId).then(result => {
      if (!current) return;
      onOrderViewed();
      if (result.success) open('view', result.data);
      else addToast(result.error, 'error');
    });
    return () => { current = false; };
  }, [initialOrderId, onOrderViewed, open, addToast]);

  async function print(order) {
    const result = await api.getChinaOrderInvoice(order.id);
    if (result.success) setDocument(result.data);
    else addToast(result.error, 'error');
  }

  async function approve(row) {
    setOpening(true);
    const result = await api.getGlobalInventory();
    setOpening(false);
    if (!result.success) return addToast(result.error, 'error');
    setApprovalStock(globalStockRows(result.data.machines, result.data.sales));
    records.open('approve', row);
  }

  const stock = globalStockRows(machines, sales);
  const dates = periodRange(period);
  const filtered = records.records.filter(row => inPeriod(row.orderDate, dates) &&
    (!filters.status || row.orderStatus === filters.status) && (!filters.customer || row.customerId === filters.customer) &&
    [row.orderNo, row.invoiceNo, row.customerSnapshot.name, row.customerSnapshot.businessName, row.customerSnapshot.phone]
      .some(value => value?.toLowerCase().includes(filters.search.toLowerCase().trim())))
    .sort((a, b) => b.orderDate.localeCompare(a.orderDate) || b.createdAt.localeCompare(a.createdAt));
  const approved = filtered.filter(row => row.orderStatus === 'APPROVED');
  const activePage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-bold text-white">Customer Orders</h2>
      <div className="flex gap-2"><button className={button} onClick={records.load}>Refresh</button>
        <button className={primary} disabled={readOnly} onClick={() => records.open('create')}>New order</button></div>
    </div>
    <div className={grid}>
      <Field label="Search orders" value={filters.search} onChange={search => { setPage(0); setFilters({ ...filters, search }); }} />
      <Field label="Order status" choices={[[ '', 'All statuses'], 'PENDING', 'APPROVED', 'CANCELLED']} value={filters.status}
        onChange={status => { setPage(0); setFilters({ ...filters, status }); }} />
      <Field label="Customer" choices={[[ '', 'All customers'], ...clients.map(client => [client.id, client.name])]} value={filters.customer}
        onChange={customer => { setPage(0); setFilters({ ...filters, customer }); }} />
      <PeriodFilter period={period} setPeriod={value => { setPage(0); setPeriod(value); }} />
    </div>
    {records.error && <p role="alert" className="text-rose-300">{records.error}</p>}
    {records.loading ? <p role="status">Loading customer orders…</p> : <>
      <Metrics values={[[ 'Total orders', filtered.length], ['Pending', filtered.filter(row => row.orderStatus === 'PENDING').length],
        ['Approved', approved.length], ['Cancelled', filtered.filter(row => row.orderStatus === 'CANCELLED').length],
        ['Approved order value', money(approved.reduce((sum, row) => sum + row.totalAmountLkr, 0))],
        ['Outstanding approved payments', money(approved.reduce((sum, row) => sum + row.outstandingAmountLkr, 0))]]} />
      <Table headers={['Order', 'Date', 'Customer / phone', 'Models / units', 'Amount', 'Order status', 'Payment status',
        'Paid / outstanding', 'Approved', 'Invoice', 'Actions']} rows={filtered.slice(activePage * pageSize, (activePage + 1) * pageSize).map(row => [
        row.id, row.orderNo, row.orderDate, [row.customerSnapshot.name, row.customerSnapshot.phone].filter(Boolean).join(' · '),
        `${new Set(row.items.map(item => item.machineId)).size} / ${row.totalQuantity}`, money(row.totalAmountLkr),
        <span key="status" className={row.orderStatus === 'APPROVED' ? 'text-emerald-300' : row.orderStatus === 'PENDING' ? 'text-amber-300' : 'text-rose-300'}>{row.orderStatus}</span>,
        row.paymentStatus || '—', row.invoiceNo ? `${money(row.paidAmountLkr)} / ${money(row.outstandingAmountLkr)}` : '—',
        row.approvalDate || '—', row.invoiceNo || '—',
        <div key="actions" className="flex flex-wrap gap-1">
          <button className={button} onClick={() => records.open('view', row)}>View order</button>
          <button className={button} onClick={() => print(row)}>Print</button>
          {row.orderStatus === 'PENDING' && <>
            <button className={primary} disabled={readOnly || opening} onClick={() => approve(row)}>Approve order</button>
            <button className={button} disabled={readOnly} onClick={() => records.open('edit', row)}>Edit</button>
            <button className={button} disabled={readOnly} onClick={() => records.open('delete', row)}>Delete</button>
          </>}
          {row.orderStatus === 'APPROVED' && <>
            <button className={button} disabled={readOnly} onClick={() => records.open('revise', row)}>Revise</button>
            {row.outstandingAmountLkr > 0 && <button className={button} disabled={readOnly} onClick={() => records.open('pay', row)}>Record payment</button>}
          </>}
          {row.orderStatus !== 'CANCELLED' && <button className={button} disabled={readOnly} onClick={() => records.open('cancel', row)}>Cancel</button>}
        </div>
      ])} />
      {filtered.length > pageSize && <div className="flex items-center gap-3">
        <button className={button} disabled={!activePage} onClick={() => setPage(activePage - 1)}>Previous page</button>
        <span>Page {activePage + 1} of {Math.ceil(filtered.length / pageSize)}</span>
        <button className={button} disabled={(activePage + 1) * pageSize >= filtered.length} onClick={() => setPage(activePage + 1)}>Next page</button>
      </div>}
    </>}
    {records.modal && <OrderForm key={records.modal.action + records.modal.record?.id} {...records} clients={clients}
      stock={records.modal.action === 'approve' && approvalStock ? approvalStock : stock} onPrint={print} />}
    {document && <ChinaOrderInvoice order={document} onClose={() => setDocument(null)} company={company} />}
  </section>;
}

