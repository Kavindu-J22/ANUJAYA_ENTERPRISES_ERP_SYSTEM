import { useCallback, useEffect, useRef, useState } from 'react';
import { api, spareApi } from '../../services/api';
import { businessDay, csvCell } from '../../utils/chinaFinance';

export const yards = { KOSGAMA: 'Kosgama Yard', AVISSAWELLA: 'Avissawella Yard' };
export const yardChoices = Object.entries(yards);
export const paymentMethods = ['Cash', 'Card', 'Bank Transfer', 'Other'];
export const categories = ['Sewing Machine Needles', 'Bobbins & Bobbin Cases', 'Hooks & Shuttle Assemblies', 'Presser Feet',
  'Feed Dogs', 'Needle Plates', 'Belts & Pulleys', 'Motors', 'Electrical Components', 'Circuit Boards & Controllers',
  'Bearings', 'Knives & Cutters', 'Loopers', 'Tension Assemblies', 'Screws, Nuts & Bolts', 'Lubricants',
  'Pneumatic Components', 'Machine Accessories', 'Tools & Equipment', 'Other Spare Parts'];
export const lkr = minor => 'LKR ' + (Number(minor || 0) / 100).toLocaleString('en-LK', {
  minimumFractionDigits: 2, maximumFractionDigits: 2
});
export const displayDate = value => value ? new Date(value).toLocaleString('en-LK', { timeZone: 'Asia/Colombo' }) : '—';
export const amountInput = { type: 'number', min: '0', step: '0.01', required: true };
export const qtyInput = { type: 'number', min: '0', step: '1', required: true };

export function match(product, query) {
  const term = query.trim().toLowerCase();
  return !term || [product.sku, product.barcode, product.name, product.brand, product.model, product.category]
    .some(value => value?.toLowerCase().includes(term));
}

export function csv(name, headers, rows) {
  const blob = new Blob(['\ufeff' + [headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n')],
    { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function useSpareResource(path, { filters = {}, interval = 0, version = 0, enabled = true } = {}) {
  const [result, setResult] = useState({ path: '', data: null, error: '' });
  const request = useRef(0);
  const serialized = JSON.stringify(filters);
  const load = useCallback(async () => {
    const marker = ++request.current;
    const mutations = api.getMutationVersion();
    const response = await spareApi.request(path, { filters: JSON.parse(serialized) });
    if (request.current !== marker || mutations !== api.getMutationVersion()) return false;
    const key = path + ':' + serialized;
    setResult(previous => ({ path: key, data: response.success ? response.data : previous.path === key ? previous.data : null,
      error: response.success ? '' : response.error }));
    return response.success;
  }, [path, serialized]);
  useEffect(() => {
    if (!enabled) return;
    load();
    if (!interval) return () => { request.current++; };
    const timer = setInterval(load, interval);
    window.addEventListener('focus', load);
    window.addEventListener('online', load);
    return () => {
      request.current++;
      clearInterval(timer);
      window.removeEventListener('focus', load);
      window.removeEventListener('online', load);
    };
  }, [load, enabled, interval, version]);
  const current = result.path === path + ':' + serialized ? result : { data: null, error: '' };
  return { ...current, loading: !current.data && !current.error && enabled, load };
}

export function monthLabel(month) {
  return new Intl.DateTimeFormat('en-LK', { month: 'long', year: 'numeric', timeZone: 'Asia/Colombo' })
    .format(new Date(month + '-01T00:00:00Z'));
}

export const today = () => businessDay();
