export function globalStockRows(machines, sales) {
  const sold = new Map();
  for (const sale of sales || []) {
    if (!sale.cancelled) sold.set(sale.machineId, (sold.get(sale.machineId) || 0) + Number(sale.qty ?? 1));
  }
  return (machines || []).map(machine => {
    const grossStock = Number(machine.initialStock ?? machine.stock ?? 0);
    const totalSold = sold.get(machine.id) || 0;
    return { ...machine, grossStock, totalSold, availableStock: Math.max(0, grossStock - totalSold) };
  });
}
