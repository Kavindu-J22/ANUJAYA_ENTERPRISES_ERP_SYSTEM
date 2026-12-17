import React, { useRef, useState } from 'react';
import { spareApi } from '../../services/api';
import { ChinaPrint, Field, Metrics, Modal, Table } from '../global/ChinaImport/ChinaOperationControls';
import { button, grid, primary } from '../global/ChinaImport/chinaOperationState';
import { amountInput, categories, csv, displayDate, lkr, match, qtyInput, today, useSpareResource, yardChoices, yards } from './sparePartsUi';

const textFields = { sku: 'SKU', barcode: 'Barcode', name: 'Item name', description: 'Description',
  category: 'Category', brand: 'Brand', model: 'Model', compatibleModels: 'Compatible machines', unit: 'Unit',
  supplier: 'Supplier', supplierReference: 'Supplier reference', notes: 'Notes' };
const prices = { purchasePrice: 'Purchase price', wholesalePrice: 'Wholesale price', retailPrice: 'Retail price' };
const initialAllocation = { total: 0, kosgama: 0, avissawella: 0, date: today(), supplier: '', reference: '', notes: '' };
const inventoryTitle = 'Spare Parts Inventory';

function Allocation({ form, setForm, min = 0 }) {
  function total(value) {
    const kosgama = Math.ceil(Number(value) / 2);
    setForm({ ...form, total: value, kosgama, avissawella: Number(value) - kosgama });
  }
  return <div className={grid}>
    <Field label="Total incoming quantity" {...qtyInput} min={min} value={form.total} onChange={total} />
    <Field label="Kosgama allocation" {...qtyInput} max={form.total} value={form.kosgama}
      onChange={value => setForm({ ...form, kosgama: value, avissawella: Number(form.total) - Number(value) })} />
    <Field label="Avissawella allocation" {...qtyInput} max={form.total} value={form.avissawella}
      onChange={value => setForm({ ...form, avissawella: value, kosgama: Number(form.total) - Number(value) })} />
  </div>;
}

function ProductEditor({ action, product, busy, error, close, save }) {
  const [form, setForm] = useState(() => ({
    ...Object.fromEntries(Object.keys(textFields).map(key => [key, product?.[key] || ''])),
    purchasePrice: product ? product.purchaseMinor / 100 : '', wholesalePrice: product ? product.wholesaleMinor / 100 : '',
    retailPrice: product ? product.retailMinor / 100 : '', reorderLevel: product?.reorderLevel ?? 0, archived: product?.archived ?? false
  }));
  const [opening, setOpening] = useState(initialAllocation);
  const set = key => value => setForm(previous => ({ ...previous, [key]: value }));
  const editing = action === 'edit';
  const title = editing ? 'Edit spare part' : 'Add new spare part';
  return <Modal title={title} submitLabel="Save spare part" busy={busy} error={error} onClose={close}
    onSubmit={() => save(editing ? { ...form, revision: product.revision } :
      { ...Object.fromEntries(Object.entries(form).filter(([key]) => key !== 'archived')),
        ...(Number(opening.total) > 0 && { opening: { ...opening, supplier: form.supplier, reference: form.supplierReference } }) })}>
    <div className={grid}>
      {Object.entries(textFields).map(([key, label]) => <Field key={key} label={label} multiline={['description', 'notes'].includes(key)}
        required={['sku', 'name', 'category'].includes(key)} list={key === 'category' ? 'spare-categories' : undefined}
        value={form[key]} onChange={set(key)} />)}
      <datalist id="spare-categories">{categories.map(category => <option key={category} value={category} />)}</datalist>
      {Object.entries(prices).map(([key, label]) => <Field key={key} label={label + ' (LKR)'} {...amountInput}
        min={key === 'purchasePrice' ? '0' : '0.01'} value={form[key]} onChange={set(key)} />)}
      <Field label="Reorder level" {...qtyInput} value={form.reorderLevel} onChange={set('reorderLevel')} />
      {editing && <Field label="Product status" choices={['Active', 'Archived']} value={form.archived ? 'Archived' : 'Active'}
        onChange={value => set('archived')(value === 'Archived')} />}
    </div>
    {!editing && <>
      <Allocation form={opening} setForm={setOpening} />
      {Number(opening.total) > 0 && <Field label="Opening stock receipt date" type="date" required value={opening.date}
        onChange={date => setOpening({ ...opening, date })} />}
    </>}
  </Modal>;
}

function StockEditor({ action, product, busy, error, close, save }) {
  const [form, setForm] = useState(() => ({ ...initialAllocation, purchasePrice: product.purchaseMinor / 100,
    quantity: 1, delta: '', source: 'KOSGAMA', destination: 'AVISSAWELLA', yard: 'KOSGAMA', reason: '' }));
  const set = key => value => setForm(previous => ({ ...previous, [key]: value }));
  const labels = { receipt: 'Receive stock', transfer: 'Transfer stock', adjustment: 'Adjust stock' };
  function submit() {
    const allowed = {
      receipt: ['total', 'kosgama', 'avissawella', 'purchasePrice', 'date', 'supplier', 'reference', 'notes'],
      transfer: ['source', 'destination', 'quantity', 'date', 'reference', 'reason'],
      adjustment: ['yard', 'delta', 'purchasePrice', 'date', 'reference', 'reason']
    }[action];
    save({ productId: product.id, ...Object.fromEntries(allowed.map(key => [key, form[key]])) });
  }
  return <Modal title={labels[action]} submitLabel={labels[action]} busy={busy} error={error} onClose={close} onSubmit={submit}>
    <p>{product.sku} · {product.name}</p>
    {action === 'receipt' && <Allocation form={form} setForm={setForm} min={1} />}
    <div className={grid}>
      {action === 'transfer' && <>
        <Field label="Source yard" choices={yardChoices} value={form.source} onChange={set('source')} />
        <Field label="Destination yard" choices={yardChoices} value={form.destination} onChange={set('destination')} />
        <Field label="Transfer quantity" {...qtyInput} min="1" max={product.balances[form.source]?.quantity || 0}
          value={form.quantity} onChange={set('quantity')} />
      </>}
      {action === 'adjustment' && <>
        <Field label="Adjustment yard" choices={yardChoices} value={form.yard} onChange={set('yard')} />
        <Field label="Quantity change (+ or − units)" {...qtyInput} min={-(product.balances[form.yard]?.quantity || 0)} value={form.delta} onChange={set('delta')} />
      </>}
      {(action === 'receipt' || (action === 'adjustment' && Number(form.delta) > 0)) &&
        <Field label="Actual unit purchase cost (LKR)" {...amountInput} value={form.purchasePrice} onChange={set('purchasePrice')} />}
      <Field label={action === 'receipt' ? 'Purchase date' : 'Movement date'} type="date" required value={form.date} onChange={set('date')} />
      <Field label="Document reference" value={form.reference} onChange={set('reference')} />
      {action === 'receipt' ? <>
        <Field label="Supplier" value={form.supplier} onChange={set('supplier')} />
        <Field label="Receipt notes" multiline value={form.notes} onChange={set('notes')} />
      </> : <Field label="Reason" multiline required value={form.reason} onChange={set('reason')} />}
    </div>
  </Modal>;
}

function MovementHistory({ product, close }) {
  const { data, error, loading } = useSpareResource('admin/stock-movements', { filters: { productId: product.id } });
  return <Modal title={'Stock history · ' + product.sku} onClose={close} error={error}>
    {loading ? <p>Loading movements…</p> : <Table headers={['Date', 'Yard', 'Movement', 'Before', 'Change', 'After', 'Value change', 'Actor', 'Reason / reference']}
      rows={(data || []).map(row => [row.id, row.businessDate, yards[row.yard], row.type, row.before, row.delta, row.after,
        lkr(row.valueDeltaMinor), row.actor, [row.reason, row.transactionId].filter(Boolean).join(' · ')])} />}
  </Modal>;
}

export function SpareInventory({ admin = false, products, error, loading, readOnly, refresh }) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [brand, setBrand] = useState('');
  const [yard, setYard] = useState('');
  const [stockStatus, setStockStatus] = useState('');
  const [visibility, setVisibility] = useState('active');
  const [modal, setModal] = useState(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [notice, setNotice] = useState('');
  const [print, setPrint] = useState(false);
  const [reconcile, setReconcile] = useState(null);
  const lock = useRef(false);
  const quantity = product => yard ? product.balances[yard]?.quantity || 0 : product.quantity;
  const records = products.filter(product => visibility === 'all' || (visibility === 'archived' ? product.archived : !product.archived));
  const selected = records.filter(product => match(product, search) && (!category || product.category === category) &&
    (!brand || product.brand === brand) && (!yard || Object.hasOwn(product.balances, yard)) &&
    (!stockStatus || (stockStatus === 'out' ? quantity(product) === 0 : quantity(product) > 0 && quantity(product) <= product.reorderLevel)));
  const status = product => quantity(product) === 0 ? 'Out of stock' : quantity(product) <= product.reorderLevel ? 'Low stock' : 'In stock';
  const headers = admin ? ['SKU', 'Barcode', 'Item', 'Brand / model', 'Category', 'Purchase', 'Wholesale', 'Retail',
    'Kosgama', 'Avissawella', 'Combined', 'Status'] : ['SKU', 'Item', 'Brand', 'Category', 'Quantity', 'Retail', 'Wholesale', 'Status'];
  const cells = product => admin ? [
    product.sku, product.barcode, product.name, [product.brand, product.model].filter(Boolean).join(' '), product.category,
    lkr(product.purchaseMinor), lkr(product.wholesaleMinor), lkr(product.retailMinor), product.balances.KOSGAMA?.quantity || 0,
    product.balances.AVISSAWELLA?.quantity || 0, product.quantity, status(product)
  ] : [product.sku, product.name, product.brand, product.category, product.quantity, lkr(product.retailMinor), lkr(product.wholesaleMinor), status(product)];

  function open(action, product) {
    setSaveError('');
    setNotice('');
    setModal({ action, product });
  }

  async function save(body) {
    if (lock.current || readOnly) return;
    lock.current = true;
    setBusy(true);
    setSaveError('');
    try {
      const { action, product } = modal;
      const paths = { create: 'products', edit: 'products/' + product?.id, archive: 'products/' + product?.id,
        receipt: 'stock-receipts', transfer: 'stock-transfers', adjustment: 'stock-adjustments' };
      const result = await spareApi.request('admin/' + paths[action],
        { method: action === 'edit' ? 'PUT' : action === 'archive' ? 'DELETE' : 'POST', body });
      if (!result.success) { setSaveError(result.error); return; }
      setModal(null);
      setNotice('Changes saved.');
      await refresh();
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  async function runReconciliation() {
    const response = await spareApi.request('admin/reconciliation');
    if (response.success) setReconcile(response.data);
    else setNotice(response.error);
  }

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-xl font-bold text-white">{inventoryTitle}</h2>
      <div className="flex flex-wrap gap-2">
        <button className={button} onClick={refresh}>Refresh inventory</button>
        {admin && <>
          <button className={button} disabled={loading} onClick={() => csv('anujaya-spare-parts', headers, selected.map(cells))}>Export CSV</button>
          <button className={button} disabled={loading} onClick={() => setPrint(true)}>Print inventory</button>
          <button className={button} onClick={runReconciliation}>Reconcile stock</button>
          <button className={primary} disabled={readOnly} onClick={() => open('create')}>Add new spare part</button>
        </>}
      </div>
    </div>
    {error && <p role="alert" className="text-amber-200">{error}</p>}
    {notice && <p role="status" className="text-sky-200">{notice}</p>}
    <div className={grid}>
      <Field label="Search inventory" value={search} onChange={setSearch} />
      <Field label="Category filter" choices={[[ '', 'All categories'], ...new Set(records.map(row => row.category))]} value={category} onChange={setCategory} />
      <Field label="Brand filter" choices={[[ '', 'All brands'], ...new Set(records.map(row => row.brand).filter(Boolean))]} value={brand} onChange={setBrand} />
      <Field label="Stock status" choices={[[ '', 'All stock'], ['low', 'Low stock'], ['out', 'Out of stock']]} value={stockStatus} onChange={setStockStatus} />
      {admin && <>
        <Field label="Yard filter" choices={[[ '', 'All yards'], ...yardChoices]} value={yard} onChange={setYard} />
        <Field label="Product status" choices={[[ 'active', 'Active'], ['archived', 'Archived'], ['all', 'All products']]} value={visibility} onChange={setVisibility} />
      </>}
    </div>
    <Metrics values={[[ 'Matching SKUs', selected.length], ['Units in scope', selected.reduce((sum, row) => sum + quantity(row), 0)],
      ['Low stock', selected.filter(row => status(row) === 'Low stock').length], ['Out of stock', selected.filter(row => !quantity(row)).length]]} />
    {loading ? <p role="status">Loading inventory…</p> : <Table headers={admin ? [...headers, 'Actions'] : headers}
      rows={selected.map(product => [product.id, ...cells(product), ...(admin ? [
        <div key="actions" className="flex min-w-36 flex-wrap gap-1">
          <button className={button} onClick={() => open('view', product)}>View</button>
          <button className={button} onClick={() => open('history', product)}>History</button>
          {['edit', 'receipt', 'transfer', 'adjustment', ...(!product.archived ? ['archive'] : [])].map(action =>
            <button key={action} disabled={readOnly} className={button} onClick={() => open(action, product)}>
              {{ edit: 'Edit', receipt: 'Receive', transfer: 'Transfer', adjustment: 'Adjust', archive: 'Archive' }[action]}
            </button>)}
        </div>
      ] : [])])} />}
    {modal && ['create', 'edit'].includes(modal.action) &&
      <ProductEditor {...modal} busy={busy} error={saveError} close={() => setModal(null)} save={save} />}
    {modal && ['receipt', 'transfer', 'adjustment'].includes(modal.action) &&
      <StockEditor {...modal} busy={busy} error={saveError} close={() => setModal(null)} save={save} />}
    {modal?.action === 'archive' && <Modal title="Archive spare part" busy={busy} error={saveError} onClose={() => setModal(null)}
      onSubmit={() => save({ revision: modal.product.revision })} submitLabel="Confirm archive">
      <p>{modal.product.name} will be unavailable at POS. Stock history and issued bills remain available.</p>
    </Modal>}
    {modal?.action === 'history' && <MovementHistory product={modal.product} close={() => setModal(null)} />}
    {modal?.action === 'view' && <Modal title={modal.product.name} onClose={() => setModal(null)}>
      <dl className={grid}>{Object.entries(textFields).map(([key, label]) => <div key={key}><dt className="text-slate-400">{label}</dt>
        <dd>{modal.product[key] || '—'}</dd></div>)}
        {yardChoices.map(([yard, label]) => {
          const balance = modal.product.balances[yard];
          return <div key={yard}><dt>{label}</dt><dd>{balance?.quantity || 0} units · Cost basis {lkr(balance?.valueMinor)}</dd></div>;
        })}
        <div><dt>Created</dt><dd>{displayDate(modal.product.createdAt)}</dd></div>
        <div><dt>Updated</dt><dd>{displayDate(modal.product.updatedAt)}</dd></div>
      </dl>
    </Modal>}
    {print && <ChinaPrint title="Spare parts inventory report" onClose={() => setPrint(false)}>
      <p>{yard ? yards[yard] : 'All yards'} · Generated {today()}</p>
      <table className="w-full table-fixed border-collapse text-xs"><thead><tr>{headers.map(label => <th className="border p-1" key={label}>{label}</th>)}</tr></thead>
        <tbody>{selected.map(row => <tr key={row.id}>{cells(row).map((cell, index) =>
          <td key={index} className="break-words border p-1">{cell}</td>)}</tr>)}</tbody></table>
    </ChinaPrint>}
    {reconcile && <Modal title="Stock reconciliation" onClose={() => setReconcile(null)}>
      <p>{reconcile.checked} product and yard balances checked · {reconcile.discrepancies.length} discrepancies</p>
      {reconcile.discrepancies.length > 0 && <Table headers={['Product', 'Yard', 'Expected units', 'Recorded units', 'Expected value', 'Recorded value']}
        rows={reconcile.discrepancies.map(row => [row.productId + row.yard, row.productId, yards[row.yard],
          row.expectedQuantity, row.storedQuantity, lkr(row.expectedValueMinor), lkr(row.storedValueMinor)])} />}
    </Modal>}
  </section>;
}
