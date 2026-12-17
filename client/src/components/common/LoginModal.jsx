import React, { useState } from 'react';
import { Eye, EyeOff, Globe2, KeyRound, Store, Warehouse } from 'lucide-react';
import { CompanyLogo } from './BrandAssets';
import { api, spareApi } from '../../services/api';

export function LoginModal({ currentPath, authNotice, onClearNotice, onLoginSuccess, onSpareLogin, onPathChange }) {
  const [portal, setPortal] = useState(currentPath === 'local' ? 'local' : 'global');
  const [partner, setPartner] = useState(false);
  const [yard, setYard] = useState('KOSGAMA');
  const [credential, setCredential] = useState('');
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const spare = portal === 'spare-parts';
  const label = spare ? 'Yard PIN or password' : partner ? 'Partner Access PIN' : 'Administrator Password';
  const tabs = [['global', 'Global ERP', Globe2], ['local', 'Local ERP', Warehouse], ['spare-parts', 'Spare Parts', Store]];

  function resetEntry() {
    setCredential('');
    setVisible(false);
    setError('');
  }

  function select(value) {
    setPortal(value);
    setPartner(false);
    resetEntry();
    if (value !== 'spare-parts') onPathChange(value);
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    onClearNotice?.();
    try {
      if (spare) {
        const result = await spareApi.request('auth/login', { method: 'POST', body: { yard, credential } });
        if (result.success) { onSpareLogin(result.data.token); return; }
        setError(result.error);
      } else {
        const result = await api.login(portal, partner ? 'PARTNER' : 'ADMIN', partner ? credential.trim() : credential);
        if (result.success && result.token && result.user) { onLoginSuccess(result.user, result.token); return; }
        setError(result.error || result.message);
      }
      setCredential('');
    } finally {
      setBusy(false);
    }
  }

  return <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/90 p-4 backdrop-blur-2xl">
    <div aria-hidden="true" className="pointer-events-none absolute h-96 w-96 rounded-full bg-emerald-600/10 blur-[100px]" />
    <section className="relative my-auto w-full max-w-md space-y-5 rounded-3xl border border-carbon-700 bg-carbon-900 p-6 text-white shadow-2xl sm:p-8">
      <header className="space-y-2 text-center">
        <CompanyLogo className="mx-auto h-14 w-14" />
        <h1 className="font-display text-2xl font-black tracking-wide">ANUJAYA ENTERPRISES</h1>
        <p className="text-xs text-slate-400">Machinery, fleet rental and spare parts ERP</p>
      </header>
      {authNotice && <p role="status" className="rounded-lg border border-slate-700 p-2 text-sm text-slate-200">{authNotice.message}</p>}
      <nav aria-label="ERP portal" className="grid grid-cols-3 gap-1 rounded-xl border border-carbon-800 bg-carbon-950 p-1">
        {tabs.map(([value, title, Icon]) => <button key={value} type="button" disabled={busy} aria-pressed={portal === value}
          className={`flex flex-col items-center gap-1 rounded-lg px-2 py-2 text-xs font-bold ${portal === value ? 'bg-emerald-700 text-white' : 'text-slate-300 hover:bg-carbon-800'}`}
          onClick={() => select(value)}><Icon size={17} />{title}</button>)}
      </nav>
      <form onSubmit={submit} className="space-y-4">
        {spare && <label className="block text-sm font-semibold">Yard
          <select className="mt-1 w-full rounded-xl border border-carbon-700 bg-carbon-950 p-2" value={yard} disabled={busy}
            onChange={event => { setYard(event.target.value); resetEntry(); }}>
            <option value="KOSGAMA">Kosgama Yard</option><option value="AVISSAWELLA">Avissawella Yard</option>
          </select>
        </label>}
        {portal === 'global' && <div className="flex gap-2 text-sm">
          {[[false, 'Administrator'], [true, 'Partner View']].map(([value, title]) => <button key={title} type="button"
            aria-pressed={partner === value} disabled={busy}
            className={`rounded-lg px-3 py-1.5 ${partner === value ? 'bg-sky-900 text-sky-200' : 'text-slate-400'}`}
            onClick={() => { setPartner(value); resetEntry(); }}>{title}</button>)}
        </div>}
        <div>
          <label htmlFor="erp-login-credential" className="text-sm font-semibold">{label}</label>
          <div className="relative mt-1">
            <input id="erp-login-credential" className="w-full rounded-xl border border-carbon-700 bg-carbon-950 p-3 pr-12 focus:border-emerald-500"
              type={visible ? 'text' : 'password'} inputMode={partner ? 'numeric' : undefined} autoComplete="current-password"
              maxLength={partner ? 6 : undefined} required autoFocus value={credential} disabled={busy} onChange={event => setCredential(event.target.value)} />
            <button type="button" aria-label={visible ? 'Hide credential' : 'Show credential'}
              className="absolute inset-y-0 right-0 px-3 text-slate-300" onClick={() => setVisible(!visible)}>
              {visible ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
        </div>
        {error && <p role="alert" className="rounded-lg border border-rose-800 bg-rose-950/60 p-2 text-sm text-rose-200">{error}</p>}
        <button className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-600 to-sky-700 p-3 font-bold disabled:opacity-50"
          disabled={busy}><KeyRound size={16} />{busy ? 'Signing in…' : spare ? 'Sign in to Spare Parts' : 'Authenticate & Enter ERP'}</button>
      </form>
    </section>
  </div>;
}
