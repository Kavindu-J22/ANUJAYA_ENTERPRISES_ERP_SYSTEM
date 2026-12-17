export function saleAmounts(sale, machine = {}, usdRate = 330) {
  const qty = Number(sale.qty ?? 1);
  const unitPrice = Number(sale.unitPrice ?? 0);
  const totalRevenue = sale.sourceOrderId ? qty * Math.round(unitPrice * 100) / 100 : qty * unitPrice;
  const unitCost = Number(sale.frozenUnitCost ?? (
    Number(machine.usdPrice ?? 0) * Number(sale.frozenExchangeRate ?? usdRate) + Number(machine.taxLKR ?? 0)
  ));
  const totalCost = qty * unitCost;
  const paidAmount = sale.paymentStatus === 'PAID' ? totalRevenue : Number(sale.paidAmount ?? sale.amountPaid ?? 0);
  return {
    qty, unitPrice, totalRevenue, unitCost, totalCost, paidAmount,
    netProfit: totalRevenue - totalCost,
    receivable: Math.max(0, sale.sourceOrderId ?
      (Math.round(totalRevenue * 100) - Math.round(paidAmount * 100)) / 100 : totalRevenue - paidAmount)
  };
}
