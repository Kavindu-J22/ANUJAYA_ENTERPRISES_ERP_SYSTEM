import React, { useState } from 'react';
import { CompanyLogo } from '../common/BrandAssets';
import { button, primary } from '../global/ChinaImport/chinaOperationState';
import { displayDate, lkr, yards } from './sparePartsUi';

export function SpareBill({ bill, onClose }) {
  const [thermal, setThermal] = useState(true);
  if (!bill) return null;
  return <div role="dialog" aria-modal="true" aria-label="Spare parts bill preview" className="fixed inset-0 z-50 overflow-auto bg-black/80 p-4">
    <div className="mx-auto my-3 max-w-3xl bg-white text-slate-900">
      <div className="no-print flex flex-wrap items-center justify-end gap-2 bg-carbon-900 p-3">
        <label className="text-sm text-slate-200">Paper <select className="rounded bg-carbon-800 p-2" value={thermal ? 'thermal' : 'A4'}
          onChange={event => setThermal(event.target.value === 'thermal')}>
          <option value="thermal">80mm thermal</option><option value="A4">A4 invoice</option>
        </select></label>
        <button className={primary} onClick={() => window.print()}>Print Bill / Save PDF</button>
        <button className={button} onClick={onClose}>Close preview</button>
      </div>
      <article id="printable-document" className={`mx-auto p-5 ${thermal ? 'spare-thermal max-w-[80mm]' : 'p-10'}`}>
        <header className="flex items-center gap-2 border-b pb-3">
          <CompanyLogo className="h-10 w-10 shrink-0" />
          <div><h1 className="font-black">ANUJAYA ENTERPRISES</h1><p>{yards[bill.yard]} · Spare Parts</p></div>
        </header>
        <div className="py-2">
          <strong>{thermal ? 'Sales Receipt' : 'Commercial Invoice'}</strong>
          <p className="break-all">{bill.billNo}</p>
          <p>{displayDate(bill.createdAt)}</p><p>{bill.cashier}</p>
          {bill.issuer?.address && <p>{bill.issuer.address}</p>}
          {bill.issuer?.phone && <p>{bill.issuer.phone}</p>}
          {bill.issuer?.email && <p className="break-all">{bill.issuer.email}</p>}
          {!thermal && bill.issuer?.registration && <p>Business registration {bill.issuer.registration}</p>}
          <p>{[bill.customer?.name, bill.customer?.company, bill.customer?.phone].filter(Boolean).join(' · ')}</p>
          {bill.status !== 'COMPLETED' && <p className="font-bold">{bill.status.replaceAll('_', ' ')}</p>}
        </div>
        <table className="w-full table-fixed text-left">
          <thead><tr className="border-y"><th className="w-[39%]">Item</th><th className="w-[11%]">Qty</th><th className="w-1/4">Unit</th><th>Total</th></tr></thead>
          <tbody>{bill.lines.map((line, index) => <tr key={index} className="border-b align-top">
            <td className="break-words py-1">{line.name}<br />{line.sku}
              {line.returnedQuantity > 0 && <div>Returned {line.returnedQuantity}</div>}</td>
            <td>{line.quantity}</td><td className="break-words">{lkr(line.unitPriceMinor)}</td><td className="break-words">{lkr(line.revenueMinor)}</td>
          </tr>)}</tbody>
        </table>
        <dl className="break-inside-avoid py-3">
          {[
            ['Total quantity', bill.quantity], ['Grand total', lkr(bill.revenueMinor)], ['Payment', bill.paymentMethod],
            ['Amount paid', lkr(bill.paidMinor)], ...(bill.paymentMethod === 'Cash' ?
              [['Cash received', lkr(bill.tenderedMinor)], ['Change', lkr(bill.changeMinor)]] : []),
            ...(bill.paymentReference ? [['Reference', bill.paymentReference]] : []),
            ...(bill.refundedMinor ? [['Refund recorded', lkr(bill.refundedMinor)]] : [])
          ].map(([label, value]) => <div key={label} className="flex justify-between gap-2"><dt>{label}</dt><dd className="break-all font-bold">{value}</dd></div>)}
        </dl>
        <p className="border-t pt-2 text-center">Thank you for your purchase.</p>
      </article>
    </div>
  </div>;
}
