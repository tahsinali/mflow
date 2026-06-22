import mongoose from 'mongoose'

const InvoiceLineSchema = new mongoose.Schema({
  description: { type: String, required: true },
  qty: { type: Number, required: true },
  unit: { type: String, default: 'kg' },
  unitCost: { type: Number, default: null },
  hsn: { type: String },
  gstRate: { type: Number, default: null },
  batchRef: { type: String, default: null },
  // determined / editable mapping:
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', default: null },
  proposedName: { type: String },
  proposedVarietyKey: { type: String },
  proposedCategory: { type: String, enum: ['grain', 'additive', 'other'], default: 'grain' },
  isNewMaterial: { type: Boolean, default: false },
  lotId: { type: String, default: null },   // set on confirm
}, { _id: false })

const VendorInvoiceDraftSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  contentHash: { type: String, index: true },   // sha256 of the file — duplicate guard
  vendorName: { type: String },
  vendorGstin: { type: String },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  invoiceNumber: { type: String },
  date: { type: Date },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },   // optional open-PO link
  status: { type: String, enum: ['review', 'confirmed', 'discarded'], default: 'review' },
  lines: { type: [InvoiceLineSchema], default: [] },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

export default mongoose.model('VendorInvoiceDraft', VendorInvoiceDraftSchema)
