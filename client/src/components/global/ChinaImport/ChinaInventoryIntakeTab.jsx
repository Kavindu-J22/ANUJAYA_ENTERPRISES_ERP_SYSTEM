import React, { useState } from 'react';
import { Warehouse, Boxes, CheckCircle2, AlertCircle, ShieldCheck } from 'lucide-react';

export function ChinaInventoryIntakeTab({ shipment, onExecuteGoodsReceipt, onVerifyWarehouseSku, readOnly }) {
  const items = shipment.items || [];
  const totalShipmentUnits = items.reduce((total, item) => total + Number(item.qtyOrdered), 0);
  const isAlreadyIntaked = items.length > 0 && items.every(item => item.qtyReceived === item.qtyOrdered);
  const [receiptDate, setReceiptDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [warehouseLocation, setWarehouseLocation] = useState('Kosgama Central Machinery Fleet Yard Bays 1-6');
  const [quantities, setQuantities] = useState({});
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const disabled = loading || readOnly || shipment.status === 'closed';
  const receiving = items.map(item => ({
    id: item.id,
    qtyReceived: Number(quantities[item.id] ?? 0),
    remaining: Math.max(0, item.qtyOrdered - (item.qtyReceived ?? 0))
  }));
  const lines = receiving.filter(item => item.qtyReceived > 0).map(({ id, qtyReceived }) => ({ id, qtyReceived }));
  const invalidQuantity = receiving.some(item => !Number.isSafeInteger(item.qtyReceived) ||
    item.qtyReceived < 0 || item.qtyReceived > item.remaining);

  const handleConfirmIntake = async () => {
    if (disabled) return;
    if (invalidQuantity) {
      setMessage('Error: Enter whole quantities within the remaining units.');
      return;
    }
    if (lines.length === 0) return;
    setLoading(true);
    setMessage('');
    try {
      await onExecuteGoodsReceipt({ receiptDate, warehouseLocation, items: lines });
      setQuantities({});
      setMessage('Physical goods receipt recorded and warehouse stock updated.');
    } catch (err) {
      setMessage(`Error: ${err.message || 'Failed to complete stock intake'}`);
    } finally {
      setLoading(false);
    }
  };

  const handleVerifySku = async item => {
    const globalMachineId = window.prompt('Confirm the exact Global Warehouse SKU for this shipment item.', item.globalMachineId || item.sku)?.trim();
    if (!globalMachineId) return;
    const reason = window.prompt('Record how you verified the SKU and confirmed that earlier warehouse stock excludes these units.')?.trim();
    if (!reason) return;
    setLoading(true);
    try {
      await onVerifyWarehouseSku(item.id, { globalMachineId, reason });
      setMessage(`Verified warehouse SKU ${globalMachineId} for ${item.sku}.`);
    } catch (error) {
      setMessage(`Error: ${error.message}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      
      {/* Top Goods Receipt Header */}
      <div className="p-6 rounded-3xl bg-carbon-900/90 border border-carbon-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-3 rounded-2xl bg-teal-500/10 border border-teal-500/20 text-teal-400">
              <Warehouse className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-display font-black text-lg text-white flex items-center gap-2">
                <span>Physical Goods Receipt & Warehouse Stock Intake</span>
                {isAlreadyIntaked && (
                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold font-mono bg-emerald-950 border border-emerald-800 text-emerald-300">
                    ✓ Stock Intake Completed
                  </span>
                )}
              </h3>
              <p className="text-xs text-slate-400 font-mono mt-0.5">
                Enter the physical quantity received for each line. The placeholder shows the remaining units.
              </p>
            </div>
          </div>

          {!isAlreadyIntaked ? (
            <button
              onClick={handleConfirmIntake}
              disabled={disabled || lines.length === 0}
              className="px-5 py-2.5 bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 text-white rounded-xl text-xs font-bold font-mono transition flex items-center gap-2 shadow-lg shadow-emerald-950/40 disabled:opacity-60"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{loading ? "Processing Intake..." : "Execute Physical Stock Intake"}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 text-xs font-mono text-emerald-400 font-bold bg-emerald-950/60 border border-emerald-800/80 px-4 py-2 rounded-xl">
              <ShieldCheck className="w-4 h-4" />
              <span>{totalShipmentUnits} Units Synced to Warehouse</span>
            </div>
          )}
        </div>

        {message && (
          <div className={`p-3 rounded-xl border text-xs font-mono ${
            message.startsWith('Error') 
              ? 'bg-rose-950 border-rose-800 text-rose-300' 
              : 'bg-emerald-950 border-emerald-800 text-emerald-300'
          }`}>
            {message}
          </div>
        )}

        {/* Goods Receipt Details Form / Review */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-4 bg-carbon-950 rounded-2xl border border-carbon-800 font-mono text-xs">
          <div>
            <label className="text-[10px] text-slate-500 uppercase block font-bold mb-1">Receipt Date</label>
            <input
              type="date"
              disabled={isAlreadyIntaked || disabled}
              value={receiptDate}
              onChange={(e) => setReceiptDate(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-carbon-900 border border-carbon-700 text-white font-bold disabled:opacity-75"
            />
          </div>

          <div>
            <label className="text-[10px] text-slate-500 uppercase block font-bold mb-1">Target Warehouse Location</label>
            <input
              type="text"
              disabled={isAlreadyIntaked || disabled}
              value={warehouseLocation}
              onChange={(e) => setWarehouseLocation(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-carbon-900 border border-carbon-700 text-white disabled:opacity-75"
            />
          </div>
        </div>

        {/* Verification Rules Warning */}
        <div className="p-3 bg-carbon-950 border border-carbon-800 rounded-xl text-xs font-mono text-slate-400 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
          <span>
            <strong>Inventory Integration Safeguard:</strong> Recording a supplier payment does <em>not</em> automatically increase stock. Physical inventory units are only credited to the Global Machinery Warehouse upon authorized physical goods receipt confirmation.
          </span>
        </div>
      </div>

      {/* Line Items Stock Intake Status Table */}
      <div className="p-6 rounded-3xl bg-carbon-900/90 border border-carbon-800 space-y-4">
        <h4 className="font-display font-black text-sm text-white flex items-center gap-2">
          <Boxes className="w-4 h-4 text-emerald-400" />
          <span>Machinery Physical Intake Status ({items.length} SKUs • {shipment.totalUnits} Units)</span>
        </h4>

        <div className="overflow-x-auto rounded-2xl border border-carbon-800 bg-carbon-950 font-mono text-xs">
          <table className="w-full text-left divide-y divide-carbon-800">
            <thead className="bg-carbon-900/90 text-slate-400 text-[10px] uppercase tracking-wider">
              <tr>
                <th className="py-3 px-3">SKU</th>
                <th className="py-3 px-3">Brand</th>
                <th className="py-3 px-4">Model Name</th>
                <th className="py-3 px-3 text-right">Qty Ordered</th>
                <th className="py-3 px-3 text-right">Qty Received</th>
                <th className="py-3 px-3 text-center">Receive now</th>
                <th className="py-3 px-3 text-center">Unit</th>
                <th className="py-3 px-4 text-center">Warehouse Sync Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-carbon-800 text-slate-300">
              {items.map((item) => {
                const remaining = Math.max(0, item.qtyOrdered - (item.qtyReceived ?? 0));
                const isItemReceived = remaining === 0;

                return (
                  <tr key={item.id} className="hover:bg-carbon-900/50 transition">
                    <td className="py-2.5 px-3 font-bold text-sky-400">
                      {item.sku}
                      {item.mappingStatus === 'verified' && <span className="block text-emerald-300">{item.globalMachineId}</span>}
                      {(item.qtyReceived ?? 0) === 0 && !isItemReceived && (
                        <button type="button" disabled={disabled} onClick={() => handleVerifySku(item)}
                          className="block text-xs text-slate-300 underline disabled:opacity-60">Verify SKU</button>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-bold text-white">{item.brand}</td>
                    <td className="py-2.5 px-4 font-bold text-slate-200">{item.model}</td>
                    <td className="py-2.5 px-3 text-right font-bold text-white">{item.qtyOrdered}</td>
                    <td className="py-2.5 px-3 text-right font-bold text-emerald-400">
                      {item.qtyReceived ?? 0}
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <input
                        aria-label={`Receive quantity for ${item.sku}`}
                        type="number" min="0" max={remaining} step="1"
                        disabled={disabled || isItemReceived}
                        value={quantities[item.id] ?? ''}
                        placeholder={String(remaining)}
                        onChange={event => setQuantities(previous => ({ ...previous, [item.id]: event.target.value }))}
                        className="w-20 rounded-lg bg-carbon-900 border border-carbon-700 p-2 text-white"
                      />
                    </td>
                    <td className="py-2.5 px-3 text-center text-slate-400 text-[10px]">{item.unit || 'SETS'}</td>
                    <td className="py-2.5 px-4 text-center">
                      <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                        isItemReceived
                          ? 'bg-emerald-950/80 border-emerald-800 text-emerald-300'
                          : 'bg-amber-950/80 border-amber-800 text-amber-300'
                      }`}>
                        {isItemReceived ? '✓ Synced to Warehouse Stock' : '⏳ Pending Physical Intake'}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

    </div>
  );
}
