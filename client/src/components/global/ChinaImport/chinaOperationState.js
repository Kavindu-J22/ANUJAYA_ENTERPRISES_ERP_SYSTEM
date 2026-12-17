import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../services/api';
import { reportingRange } from '../../../utils/chinaFinance';

export const control = 'w-full rounded-lg border border-carbon-700 bg-carbon-950 p-2 text-sm text-white';
export const button = 'rounded-lg border border-carbon-700 bg-carbon-800 px-3 py-2 text-sm font-semibold text-slate-100 hover:bg-carbon-700 disabled:opacity-40';
export const primary = 'rounded-lg bg-sky-700 px-4 py-2 text-sm font-bold text-white hover:bg-sky-600 disabled:opacity-40';
export const grid = 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3';
export const methods = ['Cash', 'Bank Transfer', 'Bank Wire / SLIPS', 'Cheque', 'Card', 'Online Transfer', 'Other'];

export const initialPeriod = { mode: 'current', value: '', end: '' };
export const periodRange = period => reportingRange(period.mode, period.value, period.end);

export const money = amount => `LKR ${Number(amount || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const amountField = { type: 'number', min: '0.01', step: '0.01', required: true };

export function paymentPayload(form, total) {
  return {
    paymentStatus: form.paymentStatus,
    paidAmountLkr: form.paymentStatus === 'PAID' ? total : form.paidAmountLkr,
    paymentMethod: form.paymentMethod || '', paymentDate: form.paymentDate || '', paymentReference: form.paymentReference || ''
  };
}

export function useChinaRecords(kind, addToast, refresh, readOnly) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modal, setModal] = useState(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const submitting = useRef(false);
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const request = ++sequence.current;
    const version = api.getMutationVersion();
    const result = await (kind === 'orders' ? api.getChinaCustomerOrders() : api.getChinaOperationalExpenses());
    if (request !== sequence.current) return;
    setLoading(false);
    if (version !== api.getMutationVersion()) return;
    if (result.success) setRecords(result.data);
    setError(result.success ? '' : result.error);
  }, [kind]);

  const cancelPendingLoad = useCallback(() => { sequence.current++; }, []);
  useEffect(() => {
    if (!readOnly) load();
    return cancelPendingLoad;
  }, [readOnly, load, cancelPendingLoad]);

  const open = useCallback((action, record) => {
    setSaveError('');
    setModal({ action, record });
  }, []);

  async function save(body) {
    if (submitting.current || readOnly) return;
    submitting.current = true;
    setBusy(true);
    setSaveError('');
    try {
      const { action, record } = modal;
      const response = await api.writeChinaRecord(kind, action, record ? { ...body, revision: record.revision } : body, record?.id);
      if (!response.success) {
        setSaveError(response.error);
        addToast(response.error, 'error');
        if (response.status === 409) await load();
        return;
      }
      setRecords(previous => [response.data, ...previous.filter(row => row.id !== response.data.id)]
        .filter(row => row.orderStatus !== 'DELETED'));
      setModal(null);
      addToast('Changes saved.', 'success');
      await Promise.all([load(), refresh()]);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return { records, loading: !readOnly && loading, error, load, modal, open, close: () => setModal(null), busy, saveError, save };
}

