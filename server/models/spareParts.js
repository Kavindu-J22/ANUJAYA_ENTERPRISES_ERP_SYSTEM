const mongoose = require('mongoose');

const YARDS = { KOSGAMA: 'Kosgama Yard', AVISSAWELLA: 'Avissawella Yard' };
const yard = { type: String, enum: Object.keys(YARDS), required: true };
const id = { type: String, unique: true, required: true };
const schema = (fields, options) => new mongoose.Schema(fields, { timestamps: true, ...options });

const product = schema({
  id, sku: { type: String, unique: true, required: true }, barcode: String,
  name: String, description: String, category: String, brand: String, model: String,
  compatibleModels: String, unit: String, supplier: String, supplierReference: String, notes: String,
  purchaseMinor: Number, retailMinor: Number, wholesaleMinor: Number, reorderLevel: Number,
  archived: Boolean, revision: Number, stockRevision: { type: Number, select: false }
});
product.index({ barcode: 1 }, { unique: true, sparse: true });
product.index({ category: 1, brand: 1 });

const balance = schema({ productId: String, yard, quantity: Number, valueMinor: Number, revision: Number });
balance.index({ yard: 1, productId: 1 }, { unique: true });

const movement = schema({
  id, productId: String, yard, type: String, before: Number, delta: Number, after: Number,
  valueDeltaMinor: Number, valueAfterMinor: Number, unitCostMinor: Number, operationId: String, transactionId: String, businessDate: String,
  reason: String, actor: String
});
movement.index({ productId: 1, yard: 1, createdAt: -1 });
movement.index({ yard: 1, businessDate: 1 });
movement.index({ transactionId: 1 });

const inventoryEvent = schema({
  id, productId: String, type: String, date: String, reason: String, reference: String, supplier: String,
  total: Number, allocations: { KOSGAMA: Number, AVISSAWELLA: Number }, purchaseMinor: Number,
  source: String, destination: String, yard, quantity: Number, valueMinor: Number, actor: String
});
inventoryEvent.path('yard').required(false);

const saleLine = new mongoose.Schema({
  id: String, productId: String, sku: String, name: String, brand: String, model: String,
  quantity: Number, mode: String, unitPriceMinor: Number, unitCostMinor: Number, revenueMinor: Number,
  costMinor: Number, profitMinor: Number, returnedQuantity: Number
}, { _id: false });
const sale = schema({
  id, billNo: { ...id }, yard, date: String, actor: String, cashier: String, status: String, revision: Number,
  customer: { name: String, phone: String, company: String }, issuer: { address: String, phone: String, email: String, registration: String },
  lines: [saleLine], quantity: Number, subtotalMinor: Number, revenueMinor: Number, costMinor: Number, profitMinor: Number,
  paymentMethod: String, paymentStatus: String, paymentReference: String, paidMinor: Number, tenderedMinor: Number, changeMinor: Number,
  refundedMinor: Number, notes: String
});
sale.index({ yard: 1, date: -1 });

const correctionLine = new mongoose.Schema({
  lineId: String, productId: String, quantity: Number, sellable: Boolean, revenueMinor: Number, costMinor: Number
}, { _id: false });
const refund = new mongoose.Schema({ id: String, amountMinor: Number, date: String, method: String, reference: String, actor: String }, { _id: false });
const correction = schema({
  id, saleId: { type: String, index: true }, yard, type: String, date: String, postingDate: String, reason: String,
  lines: [correctionLine], revenueMinor: Number, costMinor: Number, quantity: Number, lossMinor: Number,
  refundedMinor: Number, refunds: [refund], actor: String, revision: Number
});
correction.index({ yard: 1, postingDate: 1 });

const account = schema({
  _id: { type: String, enum: Object.keys(YARDS) }, passwordHash: { type: String, select: false },
  tokenVersion: Number, enabled: Boolean, setupRequired: Boolean, passwordChangedAt: Date
});
const session = schema({ _id: String, yard, version: Number, expiresAt: { type: Date, expires: 0 } });
const attempt = schema({ _id: String, count: Number, expiresAt: { type: Date, expires: 0 } });

module.exports = {
  YARDS, Product: mongoose.model('SparePart', product), Balance: mongoose.model('SparePartStock', balance),
  Movement: mongoose.model('SparePartStockMovement', movement), InventoryEvent: mongoose.model('SparePartInventoryEvent', inventoryEvent),
  Sale: mongoose.model('SparePartSale', sale), Correction: mongoose.model('SparePartSaleReturn', correction),
  Account: mongoose.model('SparePartYardAuth', account), Session: mongoose.model('SparePartYardSession', session),
  Attempt: mongoose.model('SparePartAuthAttempt', attempt)
};
