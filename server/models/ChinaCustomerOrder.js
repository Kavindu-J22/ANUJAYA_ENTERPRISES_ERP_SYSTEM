const mongoose = require('mongoose');
const { payment } = require('./chinaPayment');

const customer = new mongoose.Schema({
  name: String, businessName: String, contactPerson: String, phone: String, email: String,
  billingAddress: String, deliveryAddress: String, region: String, customerReference: String
}, { _id: false });

const item = new mongoose.Schema({
  id: String, machineId: String, brand: String, model: String, description: String,
  qty: Number, unitPrice: Number, lineTotalLkr: Number, serialNumbers: String, warranty: String,
  frozenUnitCost: Number, frozenExchangeRate: Number, ownershipCategory: String, profitAllocation: String,
  anujayaProfitShare: Number, globalProfitShare: Number, sourceShipmentId: String,
  sourceShipmentItemId: String, sourceSku: String, saleId: String
}, { _id: false });

const schema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  orderNo: { type: String, required: true, unique: true },
  orderDate: { type: String, required: true, index: true },
  customerId: { type: String, index: true }, customerSnapshot: customer,
  expectedDeliveryDate: String, deliveryInstructions: String, notes: String,
  items: [item], totalQuantity: Number, totalAmountLkr: Number,
  orderStatus: { type: String, enum: ['PENDING', 'APPROVED', 'CANCELLED', 'DELETED'], required: true },
  paymentHistory: [payment], paymentStatus: String, paymentMethod: String,
  paidAmountLkr: Number, outstandingAmountLkr: Number, paymentDate: String, paymentReference: String,
  approvalDate: String, approvedAt: Date, approvedBy: String, saleDate: String,
  dispatchDate: String, paymentTerms: String, creditDueDate: String, approvalNotes: String,
  invoiceNo: String, invoiceRevision: Number, linkedSaleIds: [String],
  cancellationReason: String, cancelledBy: String, cancelledAt: Date,
  createdBy: String, updatedBy: String, revision: { type: Number, required: true }
}, { timestamps: true });

schema.index({ orderStatus: 1, orderDate: -1 });
schema.index({ invoiceNo: 1 }, { unique: true, sparse: true });
module.exports = mongoose.model('ChinaCustomerOrder', schema);
