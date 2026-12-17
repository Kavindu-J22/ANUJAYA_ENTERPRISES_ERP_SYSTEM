const mongoose = require('mongoose');

const methods = ['Cash', 'Bank Transfer', 'Bank Wire / SLIPS', 'Cheque', 'Card', 'Online Transfer', 'Other'];
const payment = new mongoose.Schema({
  id: String, amountLkr: Number, paymentDate: String,
  paymentMethod: { type: String, enum: methods },
  paymentReference: String, notes: String, actor: String, recordedAt: Date
}, { _id: false });

module.exports = { payment, methods };
