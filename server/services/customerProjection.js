const LocalCustomer = require('../models/LocalCustomer');

// Include all declared ERP fields, including returned rentals, while retaining
// unknown legacy fields in the stored document.
const customerFields = Object.keys(LocalCustomer.schema.paths).filter(field => field !== 'rentals');
const rentalFields = Object.keys(LocalCustomer.schema.path('rentals').schema.paths);
const customerProjection = Object.fromEntries([
  ...customerFields, ...rentalFields.map(field => `rentals.${field}`),
  'rentals.returnDetails.receivedBy'
].map(field => [field, 1]));

module.exports = { customerProjection, customerFields, rentalFields };
