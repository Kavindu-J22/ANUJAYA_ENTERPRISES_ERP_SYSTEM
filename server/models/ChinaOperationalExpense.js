const mongoose = require('mongoose');
const { payment } = require('./chinaPayment');

const schema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  expenseNo: { type: String, required: true, unique: true },
  expenseDate: { type: String, required: true, index: true },
  category: { type: String, required: true, index: true },
  title: { type: String, required: true },
  description: String, payee: String, costReference: String, amountLkr: Number, paidAmountLkr: Number,
  outstandingAmountLkr: Number, paymentStatus: String, paymentMethod: String,
  paymentDate: String, paymentReference: String, paymentHistory: [payment],
  shipmentId: { type: String, index: true }, relatedOrderId: String, relatedMachineId: String,
  allocationScope: String, anujayaExpenseShare: Number, globalExpenseShare: Number,
  anujayaExpenseLkr: Number, globalExpenseLkr: Number, notes: String,
  status: { type: String, enum: ['ACTIVE', 'VOID'], required: true },
  createdBy: String, updatedBy: String, voidedBy: String, voidedAt: Date, voidReason: String,
  revision: { type: Number, required: true }
}, { timestamps: true });

schema.index({ status: 1, expenseDate: 1 });
module.exports = mongoose.model('ChinaOperationalExpense', schema);
