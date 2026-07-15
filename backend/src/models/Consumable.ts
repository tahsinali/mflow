import mongoose from 'mongoose'

// A factory consumable — a non-production supply the plant buys and uses (face masks, hairnets,
// gloves, cleaning supplies…). STANDALONE inventory: on-hand is derived from ConsumableLedger
// (receipts + manual adjustments) and is NEVER auto-deducted by production jobs. Master/config data,
// so isTest defaults false and "purge test data" never touches it.
const ConsumableSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  unit: { type: String, default: 'pieces' },
  unitCost: { type: Number },                        // price ₹/unit (default cost for reference + valuation)
  gstRate: { type: Number, default: 18 },            // consumables default to 18% GST
  hsn: { type: String },
  preferredVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  parLevel: { type: Number, default: 0 },            // reorder-up-to level (drives suggested order qty)
  amberThreshold: { type: Number, default: 0 },
  redThreshold: { type: Number, default: 0 },
  orderMultiple: { type: Number, default: 1 },
  leadTimeDays: { type: Number, default: 0 },
  active: { type: Boolean, default: true },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ConsumableSchema.index({ orgId: 1, active: 1 })
export default mongoose.model('Consumable', ConsumableSchema)
