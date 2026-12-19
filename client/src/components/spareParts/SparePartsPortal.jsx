import React, { useCallback, useEffect, useState } from 'react';
import { LogOut, Package, ShoppingCart } from 'lucide-react';
import { spareApi } from '../../services/api';
import { CompanyLogo } from '../common/BrandAssets';
import { Metrics } from '../global/ChinaImport/ChinaOperationControls';
import { button } from '../global/ChinaImport/chinaOperationState';
import { SpareFirstLogin } from './SpareAccounts';
import { SpareInventory } from './SpareInventory';
import { SparePOS } from './SparePOS';
import { SpareReports } from './SpareReports';
import { SpareSales } from './SpareSales';
import { useSpareResource, yards } from './sparePartsUi';

function Tabs({ tabs, active, select }) {
  return <nav className="flex flex-wrap gap-2" aria-label="Spare parts navigation">
    {tabs.map(([id, title]) => <button key={id} className={button + (active === id ? ' bg-sky-800' : '')}
      aria-pressed={active === id} onClick={() => select(id)}>{title}</button>)}
  </nav>;
}

export function SparePartsAdmin({ dataStale }) {
  const [tab, setTab] = useState('inventory');
  const [version, setVersion] = useState(0);
  const inventory = useSpareResource('admin/inventory', { interval: 15000 });
  const refresh = async () => {
    setVersion(previous => previous + 1);
    await inventory.load();
  };
  const readOnly = dataStale || !inventory.data || Boolean(inventory.error);
  return <div className="space-y-4">
    <Tabs tabs={[[ 'inventory', 'Inventory'], ['sales', 'Sales history'], ['report', 'Yard financial reports']]} active={tab} select={setTab} />
    {tab === 'inventory' && (Array.isArray(inventory.data)
      ? <SpareInventory admin products={inventory.data} readOnly={readOnly} loading={inventory.loading} error={inventory.error} refresh={refresh} />
      : <div role="status">
        {inventory.error || 'Loading Spare Parts Inventory…'}
        {inventory.error && <button className={button + ' ml-2'} onClick={refresh}>Retry inventory</button>}
      </div>)}
    {tab === 'sales' && <SpareSales admin readOnly={readOnly} version={version} refresh={refresh} />}
    {tab === 'report' && <SpareReports admin version={version} />}
  </div>;
}

function Terminal({ unavailable, setUnavailable }) {
  const [tab, setTab] = useState('dashboard');
  const [version, setVersion] = useState(0);
  const inventory = useSpareResource('yard/inventory', { interval: 12000 });
  const readOnly = unavailable || !inventory.data || Boolean(inventory.error);
  const refresh = async () => {
    setVersion(previous => previous + 1);
    if (await inventory.load()) setUnavailable(false);
  };
  useEffect(() => {
    if (inventory.data && !inventory.error) setUnavailable(false);
  }, [inventory.data, inventory.error, setUnavailable]);
  useEffect(() => { spareApi.setReadOnly(readOnly); }, [readOnly]);
  const inventoryReady = Array.isArray(inventory.data);
  const products = inventoryReady ? inventory.data : [];
  const tabs = [['dashboard', 'Dashboard'], ['pos', 'Cashier POS'], ['inventory', 'Spare Parts Inventory'],
    ['sales', 'Sales History'], ['reports', 'Monthly Reports'], ['profit', 'Profit & Maintenance']];
  return <main className="mx-auto w-full max-w-screen-2xl space-y-5 p-4 sm:p-6">
    <Tabs tabs={tabs} active={tab} select={setTab} />
    {(unavailable || inventory.error) && <div role="alert" className="rounded-xl border border-amber-700 bg-amber-950/60 p-3 text-amber-100">
      Inventory is temporarily read-only. {inventory.error}
      <button className={button + ' ml-2'} onClick={refresh}>Retry refresh</button>
    </div>}
    {inventory.loading && ['dashboard', 'inventory', 'pos'].includes(tab) && <p role="status">Loading Spare Parts Inventory…</p>}
    {tab === 'dashboard' && <>
      <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-carbon-700 p-5">
        <div><h2 className="flex items-center gap-2 text-xl font-bold"><Package size={21} /> Yard dashboard</h2>
          <p className="mt-1 text-sm text-slate-400">Current stock and this month’s spare parts activity</p></div>
        <button className={button} onClick={() => setTab('pos')}><ShoppingCart className="mr-1 inline h-4 w-4" /> Open POS</button>
      </div>
      {inventoryReady && <Metrics values={[[ 'Active products', products.filter(row => !row.archived).length],
        ['Available units', products.reduce((sum, row) => sum + (row.archived ? 0 : row.quantity), 0)],
        ['Low stock', products.filter(row => !row.archived && row.quantity > 0 && row.quantity <= row.reorderLevel).length],
        ['Out of stock', products.filter(row => !row.archived && row.quantity === 0).length]]} />}
      <SpareReports version={version} heading="Yard financial summary" />
    </>}
    {tab === 'inventory' && inventoryReady && <SpareInventory products={products} loading={inventory.loading} error={inventory.error} refresh={refresh} readOnly />}
    {inventoryReady && <div hidden={tab !== 'pos'}><SparePOS active={tab === 'pos'} products={products} readOnly={readOnly} refresh={refresh} /></div>}
    {tab === 'sales' && <SpareSales version={version} refresh={refresh} readOnly={readOnly} />}
    {tab === 'reports' && <SpareReports version={version} heading="Monthly Sales Reports" />}
    {tab === 'profit' && <SpareReports version={version} />}
  </main>;
}

export function SparePartsPortal({ onExit }) {
  const [user, setUser] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState('');
  const verify = useCallback(async () => {
    const token = spareApi.getToken();
    const response = await spareApi.request('auth/session');
    if (spareApi.getToken() !== token) return;
    if (response.success) { setUser(response.data.user); setError(''); }
    else if (response.status === 401 || response.status === 403) onExit('Your yard session ended. Sign in again.');
    else setError(response.error);
  }, [onExit]);

  useEffect(() => {
    spareApi.setReadOnly(true);
    spareApi.setHandlers(() => onExit('Your yard session ended. Sign in again.'), () => setUnavailable(true));
    verify();
    const timer = setInterval(verify, 20000);
    window.addEventListener('online', verify);
    return () => {
      spareApi.setReadOnly(true);
      spareApi.setHandlers(null, null);
      clearInterval(timer);
      window.removeEventListener('online', verify);
    };
  }, [verify, onExit]);

  async function logout() {
    const response = await spareApi.request('auth/logout', { method: 'POST' });
    onExit(response.success ? 'Signed out of the yard terminal.' : 'Signed out locally. Server session revocation could not be confirmed.');
  }

  return <div className="min-h-screen bg-carbon-950 text-slate-100">
    <header className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-carbon-700 bg-carbon-900 px-5 py-4">
      <div className="flex items-center gap-3"><CompanyLogo className="h-11 w-11" /><div><h1 className="font-black">ANUJAYA ENTERPRISES</h1>
        <p className="text-sm text-sky-300">Spare Parts {user && '· ' + yards[user.yard]}</p></div></div>
      {user && !user.setupRequired && <button className={button} onClick={logout}><LogOut className="mr-1 inline h-4 w-4" /> Sign out</button>}
    </header>
    {user ? user.setupRequired ? <SpareFirstLogin yard={yards[user.yard]} onComplete={onExit} onLogout={logout} /> :
      <Terminal unavailable={unavailable} setUnavailable={setUnavailable} /> :
      <div className="p-6">{error ? <><p role="alert">{error}</p><button className={button} onClick={verify}>Retry sign-in check</button>
        <button className={button} onClick={logout}>Sign out</button></> : <p role="status">Verifying yard session…</p>}</div>}
  </div>;
}
