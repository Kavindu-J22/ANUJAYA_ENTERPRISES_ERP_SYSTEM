import React, { useEffect, useRef, useState } from 'react';
import { Barcode, Search, ShoppingCart } from 'lucide-react';
import { spareApi } from '../../services/api';
import { Field } from '../global/ChinaImport/ChinaOperationControls';
import { button, control, grid, primary } from '../global/ChinaImport/chinaOperationState';
import { amountInput, lkr, match, paymentMethods } from './sparePartsUi';
import { SpareBill } from './SpareBill';

export function SparePOS({ products, readOnly, refresh, active }) {
  const [search, setSearch] = useState('');
  const [scan, setScan] = useState('');
  const [category, setCategory] = useState('');
  const [cart, setCart] = useState([]);
  const [customer, setCustomer] = useState({ name: '', phone: '', company: '' });
  const [method, setMethod] = useState('Cash');
  const [payment, setPayment] = useState('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [bill, setBill] = useState(null);
  const [lastBill, setLastBill] = useState(null);
  const [pendingRequest, setPendingRequest] = useState(null);
  const searchRef = useRef(null);
  const checkoutRef = useRef(null);
  const submitting = useRef(false);
  const available = products.filter(product => !product.archived);
  const map = new Map(available.map(product => [product.id, product]));
  const visible = available.filter(product => match(product, search) && (!category || product.category === category));
  const total = cart.reduce((sum, row) => sum + row.quantity * row.priceMinor, 0);
  const count = cart.reduce((sum, row) => sum + row.quantity, 0);
  const payable = Math.round(Number(payment || 0) * 100);
  const currentPrice = row => map.get(row.productId)?.[row.mode === 'Retail' ? 'retailMinor' : 'wholesaleMinor'];
  const changed = cart.some(row => currentPrice(row) !== row.priceMinor || (map.get(row.productId)?.quantity || 0) < row.quantity);

  useEffect(() => {
    if (!active) return;
    const keys = event => {
      if (event.key === 'F2') { event.preventDefault(); searchRef.current?.focus(); }
      if (event.key === 'F4') { event.preventDefault(); checkoutRef.current?.focus(); }
    };
    window.addEventListener('keydown', keys);
    searchRef.current?.focus();
    return () => window.removeEventListener('keydown', keys);
  }, [active]);

  function add(product) {
    if (pendingRequest || busy) return;
    setCart(previous => {
      const existing = previous.find(row => row.productId === product.id);
      if ((existing?.quantity || 0) >= product.quantity) return previous;
      return existing ? previous.map(row => row === existing ? { ...row, quantity: row.quantity + 1 } : row) :
        [...previous, { productId: product.id, name: product.name, sku: product.sku, mode: 'Retail', quantity: 1, priceMinor: product.retailMinor }];
    });
    setError('');
  }

  function scanItem(event) {
    event.preventDefault();
    const value = scan.trim();
    const product = available.find(row => row.barcode === value) ||
      available.find(row => row.sku === value.toUpperCase());
    if (pendingRequest || busy) return;
    if (!value || !product) { setError('No spare part matches this barcode or SKU.'); return; }
    if (product.quantity <= (cart.find(row => row.productId === product.id)?.quantity || 0)) {
      setError('No more units are available for ' + product.sku + '.');
      return;
    }
    add(product);
    setScan('');
  }

  function update(line, values) {
    setCart(previous => previous.map(row => row.productId === line.productId ? { ...row, ...values } : row));
  }

  function review() {
    setCart(previous => previous.map(row => {
      const product = map.get(row.productId);
      return { ...row, priceMinor: currentPrice(row) ?? row.priceMinor, quantity: Math.min(row.quantity, product?.quantity || 0) };
    }).filter(row => row.quantity > 0));
    setError('Cart updated to current stock and prices. Check quantities before checkout.');
  }

  async function checkout() {
    if (submitting.current || readOnly || (!pendingRequest && (changed || !cart.length))) return;
    if (!pendingRequest && ((method === 'Cash' && payable < total) || (method !== 'Cash' && payable !== total))) {
      setError('Enter the full payment amount before checkout.');
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const body = pendingRequest || {
        items: cart.map(({ productId, quantity, mode, priceMinor }) => ({ productId, quantity, mode, expectedPrice: priceMinor / 100 })),
        paymentMethod: method, paymentReference: reference, ...(method === 'Cash' ? { tendered: payment } : { paid: payment }), customer
      };
      const result = await spareApi.request('yard/sales', { method: 'POST', body });
      if (!result.success) {
        const uncertain = !result.status || result.status >= 500 || result.status === 408;
        setPendingRequest(uncertain ? body : null);
        setError(uncertain ? 'Sale confirmation is pending. Retry this checkout when the yard is online.' : result.error);
        if (result.status === 409) await refresh();
        return;
      }
      setPendingRequest(null);
      setCart([]);
      setPayment('');
      setReference('');
      setCustomer({ name: '', phone: '', company: '' });
      setSearch('');
      setLastBill(result.data.id);
      const printed = await spareApi.request('yard/sales/' + result.data.id + '/bill');
      if (printed.success) setBill(printed.data);
      else setError('Sale completed. Open the existing bill from Sales History.');
      await refresh();
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  async function reprint() {
    const result = await spareApi.request('yard/sales/' + lastBill + '/bill');
    if (result.success) setBill(result.data);
    else setError(result.error);
  }

  return <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(400px,0.85fr)]">
    <section className="min-w-0 space-y-3">
      <h2 className="text-xl font-bold text-white">Cashier POS</h2>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-1 text-sm font-semibold"><span className="flex items-center gap-2"><Search size={16} /> Search products · F2</span>
          <input ref={searchRef} className={control + ' py-3'} value={search} onChange={event => setSearch(event.target.value)}
            placeholder="Name, item code, brand or model" />
        </label>
        <form onSubmit={scanItem}><label className="space-y-1 text-sm font-semibold"><span className="flex items-center gap-2"><Barcode size={18} /> Scan barcode or SKU</span>
          <input className={control + ' py-3'} value={scan} onChange={event => setScan(event.target.value)} placeholder="Scan and press Enter" />
        </label></form>
      </div>
      <Field label="Category" value={category} choices={[[ '', 'All categories'], ...new Set(available.map(row => row.category))]} onChange={setCategory} />
      <div className="grid gap-2 sm:grid-cols-2">
        {visible.slice(0, 60).map(product => <article key={product.id} className="glass-card flex min-w-0 flex-col gap-2 rounded-xl border border-carbon-700 p-3">
          <div className="flex justify-between gap-2 text-xs text-slate-400"><span>{product.sku}</span>
            <span className={product.quantity <= product.reorderLevel ? 'text-amber-300' : 'text-emerald-300'}>{product.quantity} available</span></div>
          <h3 className="font-bold text-white">{product.name}</h3>
          <div className="text-xs text-slate-300">Retail {lkr(product.retailMinor)} · Wholesale {lkr(product.wholesaleMinor)}</div>
          {(product.belowCostRetail || product.belowCostWholesale) && <p className="text-xs text-amber-300">
            Below stock cost: {[product.belowCostRetail && 'Retail', product.belowCostWholesale && 'Wholesale'].filter(Boolean).join(', ')}
          </p>}
          <button className={button} disabled={busy || Boolean(pendingRequest) || product.quantity <= (cart.find(row => row.productId === product.id)?.quantity || 0)}
            onClick={() => add(product)}>Add to cart</button>
        </article>)}
      </div>
      {!visible.length && <p className="text-slate-400">No matching products.</p>}
      {visible.length > 60 && <p className="text-sm text-slate-400">Showing the first 60 matches. Narrow your search for more products.</p>}
    </section>
    <section className="glass-card h-fit min-w-0 space-y-4 rounded-2xl border border-carbon-700 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-bold"><ShoppingCart size={19} /> Current cart</h2>
        <button className={button} disabled={busy || Boolean(pendingRequest) || !cart.length} onClick={() => { setCart([]); setPayment(''); setError(''); }}>Clear cart</button>
      </div>
      {cart.length === 0 && <p className="text-sm text-slate-400">Add a product or scan a barcode to start a sale.</p>}
      {cart.map(row => {
        const product = map.get(row.productId);
        const limit = product?.quantity || 0;
        return <article key={row.productId} className="space-y-2 rounded-xl border border-carbon-800 p-3">
          <div className="flex justify-between gap-2"><strong>{row.name}</strong><strong>{lkr(row.priceMinor * row.quantity)}</strong></div>
          <div className="grid items-end gap-2 sm:grid-cols-2">
            <div><span className="text-xs text-slate-300">Quantity</span>
              <div className="flex gap-1">
                <button className={button} disabled={busy || Boolean(pendingRequest) || row.quantity <= 1} aria-label={'Decrease ' + row.name}
                  onClick={() => update(row, { quantity: row.quantity - 1 })}>−</button>
                <input type="number" aria-label={'Quantity for ' + row.name} className={control} min="1" max={limit} step="1"
                  disabled={busy || Boolean(pendingRequest)} value={row.quantity} onChange={event => {
                    const value = Number(event.target.value);
                    if (Number.isInteger(value) && value >= 1 && value <= limit) update(row, { quantity: value });
                  }} />
                <button className={button} disabled={busy || Boolean(pendingRequest) || row.quantity >= limit} aria-label={'Increase ' + row.name}
                  onClick={() => update(row, { quantity: row.quantity + 1 })}>+</button>
              </div>
            </div>
            <Field label={'Price mode for ' + row.name} choices={['Retail', 'Wholesale']} value={row.mode} disabled={!product || busy || Boolean(pendingRequest)}
              onChange={mode => update(row, { mode, priceMinor: product[mode === 'Retail' ? 'retailMinor' : 'wholesaleMinor'] })} />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs"><span>{lkr(row.priceMinor)} each</span>
            <button className={button} disabled={busy || Boolean(pendingRequest)} onClick={() => setCart(previous => previous.filter(item => item !== row))}>Remove</button>
          </div>
        </article>;
      })}
      {changed && !pendingRequest && <div role="alert" className="space-y-2 text-amber-200">
        <p>Stock or pricing changed for a cart item.</p><button className={button} onClick={review}>Review current stock and prices</button>
      </div>}
      <dl className="grid grid-cols-2 gap-2 border-t border-carbon-700 pt-3">
        <dt>Units</dt><dd className="text-right">{count}</dd><dt>Subtotal</dt><dd className="text-right">{lkr(total)}</dd>
        <dt className="text-lg font-bold">Grand total</dt><dd className="text-right text-xl font-black text-emerald-300">{lkr(total)}</dd>
      </dl>
      <div className={grid}>
        <Field label="Payment method" choices={paymentMethods} value={method} disabled={busy || Boolean(pendingRequest)}
          onChange={value => { setMethod(value); setPayment(value === 'Cash' ? '' : (total / 100).toFixed(2)); }} />
        <label className="text-xs font-semibold" htmlFor="pos-payment">{method === 'Cash' ? 'Cash received (LKR) · F4' : 'Amount paid (LKR) · F4'}
          <input id="pos-payment" ref={checkoutRef} className={control + ' mt-1'} {...amountInput} value={payment}
            disabled={busy || Boolean(pendingRequest)} onChange={event => setPayment(event.target.value)} />
        </label>
        <Field label="Payment reference" value={reference} onChange={setReference} disabled={busy || Boolean(pendingRequest)} />
      </div>
      {method === 'Cash' && <p className="text-sm text-slate-300">Change {lkr(Math.max(0, payable - total))}</p>}
      <details className="space-y-2"><summary className="cursor-pointer font-semibold">Customer details</summary>
        <div className={grid}>{Object.entries({ name: 'Customer name', phone: 'Customer phone', company: 'Customer company' }).map(([key, label]) =>
          <Field key={key} label={label} value={customer[key]} onChange={value => setCustomer({ ...customer, [key]: value })} disabled={busy || Boolean(pendingRequest)} />)}</div>
      </details>
      {error && <p role="alert" className="text-sm text-amber-200">{error}</p>}
      <button className={primary + ' w-full py-3'} disabled={readOnly || busy || (!pendingRequest && (changed || !cart.length))} onClick={checkout}>
        {busy ? 'Completing sale…' : pendingRequest ? 'Retry original checkout' : 'Complete sale & preview bill'}
      </button>
      {lastBill && <button className={button} onClick={reprint}>Reprint last bill</button>}
    </section>
    {active && bill && <SpareBill bill={bill} onClose={() => { setBill(null); searchRef.current?.focus(); }} />}
  </div>;
}
