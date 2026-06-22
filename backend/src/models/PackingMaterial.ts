import mongoose from 'mongoose'

// One stock-keeping packing material (pouch/label/consumable). On-hand is derived
// from MaterialLedger, not stored here. Config (vendor/thresholds/par) lives on the item.
const PackingMaterialSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  category: { type: String, required: true,
    enum: ['printed_pouch', 'blank_pouch', 'front_label', 'back_label', 'consumable'] },
  name: { type: String, required: true },
  size: { type: String },          // pouches: '500g'|'1kg'|'5kg'
  productSku: { type: String },    // printed_pouch + labels link to a product-SKU
  tracking: { type: String, enum: ['derived', 'manual'], required: true },
  unit: { type: String, default: 'pieces' },
  unitCost: { type: Number },                        // standard cost per unit (INR); for inventory valuation
  preferredVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  parLevel: { type: Number, default: 0 },
  amberThreshold: { type: Number, default: 0 },
  redThreshold: { type: Number, default: 0 },
  orderMultiple: { type: Number, default: 1 },
  leadTimeDays: { type: Number, default: 0 },        // supplier lead time (days); drives the future low-stock alert lookahead
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

PackingMaterialSchema.index({ orgId: 1, active: 1 })
export default mongoose.model('PackingMaterial', PackingMaterialSchema)
