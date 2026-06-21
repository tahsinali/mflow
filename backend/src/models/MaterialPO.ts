import mongoose from 'mongoose'

const MaterialPOSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
  poNumber: { type: String, required: true },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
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
  isTest: { type: Boolean, default: false }, // pilot-mode rows; swept by admin purge
}, { timestamps: true })

MaterialPOSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('MaterialPO', MaterialPOSchema)
