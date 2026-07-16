import mongoose from 'mongoose'

const MaterialPOSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
  poNumber: { type: String, required: true },
  // Line resolution by kind (resolved manually by callers; no code populates lines):
  //   'packing'      → lines.materialId refs PackingMaterial
  //   'raw' / 'intermediate' → refs RawMaterial (intermediate = the non-grain bulk-material subset)
  //   'whitelabel'   → refs ClientSkuMapping (outsourced finished-goods SKUs)
  //   'consumable'   → refs Consumable (standalone factory-supplies inventory; no job deduction)
  // Existing rows + call sites default to 'packing'.
  kind: { type: String, enum: ['packing', 'raw', 'intermediate', 'whitelabel', 'consumable'], default: 'packing' },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, required: true },
    qtyOrdered: { type: Number, required: true },
    qtyReceived: { type: Number, default: 0 },
    // Cost price (₹/unit). estUnitCost = the good-faith estimate entered at raise; it is REQUIRED
    // on every line before an approver can approve. unitCost = the exact cost captured at receipt
    // (may differ from the estimate) — see materialPoLifecycle.allLinesPriced.
    estUnitCost: { type: Number },
    unitCost: { type: Number },
    gstRate: { type: Number },   // % GST entered on the PO (drives the PDF tax totals)
  }],
  // 'pending_approval' = a non-approver (e.g. supervisor) submitted a draft and it awaits a
  // plant/inventory manager. Managers submit straight to 'approved'.
  status: { type: String, required: true,
    enum: ['draft', 'pending_approval', 'approved', 'sent', 'partially_received', 'received', 'closed'],
    default: 'draft' },
  createdBy: { type: String, required: true },
  createdByName: { type: String },
  approvedBy: { type: String },
  approvedByName: { type: String },
  approvedAt: { type: Date },
  // Who last recorded a goods receipt against this PO (updated on each receive, incl. partials).
  receivedBy: { type: String },
  receivedByName: { type: String },
  receivedAt: { type: Date },
  // Goods-receipt evidence: one entry per receive event (partials included). The receipt photo is
  // captured at the point of receiving (camera on the floor) and stored in Firebase Storage under
  // receipts/{orgId}/… — we keep only the download URL here. At least one photo is REQUIRED on every
  // receive (enforced in each kind's /receive route).
  receipts: [{
    photoUrl: { type: String, required: true },
    receivedBy: { type: String },
    receivedByName: { type: String },
    receivedAt: { type: Date },
  }],
  pdfGeneratedAt: { type: Date },
}, { timestamps: true })

MaterialPOSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('MaterialPO', MaterialPOSchema)
