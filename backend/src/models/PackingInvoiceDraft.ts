import mongoose from 'mongoose'

// A parsed packing-material vendor invoice held for review before it writes MaterialLedger receipts.
// Mirrors VendorInvoiceDraft (raw) but matches lines to PackingMaterial + packing categories.
const PACKING_CATEGORIES = ['printed_pouch', 'blank_pouch', 'front_label', 'back_label', 'consumable']

const PackingInvoiceLineSchema = new mongoose.Schema({
  description: { type: String, required: true },
  qty: { type: Number, required: true },
  unit: { type: String, default: 'pieces' },
  unitCost: { type: Number, default: null },
  hsn: { type: String },
  gstRate: { type: Number, default: null },
  batchRef: { type: String, default: null },
  // determined / editable mapping:
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', default: null },
  proposedName: { type: String },
  proposedCategory: { type: String, enum: PACKING_CATEGORIES, default: 'consumable' },
  proposedSize: { type: String, default: null },
  isNewMaterial: { type: Boolean, default: false },
}, { _id: false })

const PackingInvoiceDraftSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  contentHash: { type: String, index: true },   // sha256 of the file — duplicate guard
  vendorName: { type: String },
  vendorGstin: { type: String },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  invoiceNumber: { type: String },
  date: { type: Date },
  status: { type: String, enum: ['review', 'confirmed', 'discarded'], default: 'review' },
  lines: { type: [PackingInvoiceLineSchema], default: [] },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

export default mongoose.model('PackingInvoiceDraft', PackingInvoiceDraftSchema)
export { PACKING_CATEGORIES }
