import mongoose from 'mongoose'

const MaterialPOSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
  poNumber: { type: String, required: true },
  // 'packing' → lines.materialId refs PackingMaterial; 'raw' → refs RawMaterial (resolved manually
  // by callers; no code populates lines). Existing rows + call sites default to 'packing'.
  kind: { type: String, enum: ['packing', 'raw'], default: 'packing' },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, required: true },
    qtyOrdered: { type: Number, required: true },
    qtyReceived: { type: Number, default: 0 },
  }],
  status: { type: String, required: true,
    enum: ['draft', 'approved', 'sent', 'partially_received', 'received', 'closed'],
    default: 'draft' },
  createdBy: { type: String, required: true },
  approvedBy: { type: String },
  approvedAt: { type: Date },
  pdfGeneratedAt: { type: Date },
  isTest: { type: Boolean, default: false }, // master/config — not swept by purge
}, { timestamps: true })

MaterialPOSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('MaterialPO', MaterialPOSchema)
