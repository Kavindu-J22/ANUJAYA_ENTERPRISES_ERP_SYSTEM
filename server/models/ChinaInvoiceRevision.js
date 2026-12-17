const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  orderId: { type: String, required: true },
  revision: { type: Number, required: true },
  snapshot: { type: mongoose.Schema.Types.Mixed, required: true },
  actor: String
}, { timestamps: true });

schema.index({ orderId: 1, revision: 1 }, { unique: true });
module.exports = mongoose.model('ChinaInvoiceRevision', schema);
