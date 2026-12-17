import React, { useRef, useState } from 'react';
import { spareApi } from '../../services/api';
import { Field, Modal } from '../global/ChinaImport/ChinaOperationControls';
import { button, grid, primary } from '../global/ChinaImport/chinaOperationState';
import { displayDate, useSpareResource } from './sparePartsUi';

export function SpareAccounts({ readOnly }) {
  const resource = useSpareResource('admin/yard-accounts');
  const [account, setAccount] = useState(null);
  const [form, setForm] = useState({});
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lock = useRef(false);
  function open(row) {
    setAccount(row);
    setForm({ currentPassword: '', newPassword: '', confirmPassword: '', enabled: row.configured ? row.enabled : true, revision: row.revision });
    setShow(false);
    setError('');
  }
  async function save() {
    if (lock.current || readOnly) return;
    lock.current = true;
    setBusy(true);
    try {
      const result = await spareApi.request('admin/yard-accounts/' + account.yard + '/change-password', { method: 'POST', body: form });
      if (!result.success) { setError(result.error); return; }
      setNotice(account.name + ' account updated. Its existing sessions were revoked.');
      setAccount(null);
      setForm({});
      await resource.load();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <section className="space-y-3 rounded-2xl border border-carbon-800 bg-carbon-900 p-5">
    <h3 className="text-lg font-bold">Spare Parts Login Management</h3>
    {resource.loading && <p>Loading yard accounts…</p>}
    {resource.error && <p role="alert">{resource.error}</p>}
    {notice && <p role="status" className="text-emerald-300">{notice}</p>}
    <div className="grid gap-3 sm:grid-cols-2">{(resource.data || []).map(row => <article key={row.yard} className="rounded-xl border border-carbon-700 p-4">
      <h4 className="font-bold">{row.name} Login</h4>
      <p className="text-sm text-slate-300">{row.enabled ? 'Enabled' : 'Disabled'} · {row.configured ? row.setupRequired ? 'Temporary credential' : 'Configured' : 'Awaiting setup'}</p>
      <p className="text-sm text-slate-300">Last change {displayDate(row.passwordChangedAt)}</p>
      <button className={button + ' mt-2'} disabled={readOnly} onClick={() => open(row)}>Manage credential</button>
    </article>)}</div>
    {account && <Modal title={account.name + ' login'} onClose={() => { setAccount(null); setForm({}); }}
      submitLabel="Save and revoke yard sessions" busy={busy} error={error} onSubmit={save}>
      <p>Confirm your Admin password. Enter a new PIN of six or more digits or a strong password to replace the yard credential.</p>
      <div className={grid}>
        {Object.entries({ currentPassword: 'Current Admin password', newPassword: 'New yard PIN or password', confirmPassword: 'Confirm new yard credential' })
          .map(([key, label]) => <Field key={key} label={label} type={show ? 'text' : 'password'} required={key === 'currentPassword' || !account.configured}
            autoComplete={key === 'currentPassword' ? 'current-password' : 'new-password'} value={form[key]} onChange={value => setForm({ ...form, [key]: value })} />)}
        <Field label="Yard access" choices={['Enabled', 'Disabled']} value={form.enabled ? 'Enabled' : 'Disabled'}
          onChange={value => setForm({ ...form, enabled: value === 'Enabled' })} />
      </div>
      <button type="button" className={button} onClick={() => setShow(!show)}>{show ? 'Hide credentials' : 'Show credentials'}</button>
    </Modal>}
  </section>;
}

export function SpareFirstLogin({ yard, onComplete, onLogout }) {
  const [form, setForm] = useState({ newPassword: '', confirmPassword: '' });
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  async function submit(event) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const result = await spareApi.request('auth/setup', { method: 'POST', body: form });
      if (result.success) onComplete('Yard credential changed. Sign in with the new credential.');
      else setError(result.error);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <section className="mx-auto max-w-lg space-y-3 rounded-xl border border-carbon-700 bg-carbon-900 p-6 text-white">
    <h2 className="text-lg font-bold">{yard} credential setup</h2>
    <p>Choose a new PIN of at least six digits or a strong password before opening the cashier terminal.</p>
    <form className="space-y-3" onSubmit={submit}>
      <Field label="New PIN or password" type={show ? 'text' : 'password'} required autoComplete="new-password" value={form.newPassword}
        onChange={newPassword => setForm({ ...form, newPassword })} />
      <Field label="Confirm new credential" type={show ? 'text' : 'password'} required autoComplete="new-password" value={form.confirmPassword}
        onChange={confirmPassword => setForm({ ...form, confirmPassword })} />
      {error && <p role="alert" className="text-rose-300">{error}</p>}
      <div className="flex flex-wrap gap-2"><button type="button" className={button} onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button>
        <button className={primary} disabled={busy}>Change credential</button>
        <button type="button" className={button} onClick={onLogout}>Sign out</button></div>
    </form>
  </section>;
}
