import mongoose from 'mongoose'

// One received batch of a raw material ("lot"). qtyReceived is the physical delivery;
// remaining is DERIVED from RawMaterialLedger (Σ delta for this lotId), never stored.
// A QC-hold lot is created `quarantined` with no receipt ledger row until released.
const GrainLotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true, index: true },
  lotId: { type: String, required: true },          // human/internal id e.g. 'GRN-WH-001'
  supplierBatchRef: { type: String },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  qtyReceived: { type: Number, required: true },
  unitCost: { type: Number },                       // purchase cost per unit at receipt (INR); for valuation
  status: { type: String, enum: ['open', 'exhausted', 'closed', 'quarantined'], default: 'open' },
  qc: {
    moisture: { type: Number },
    foreignMatter: { type: Number },
    result: { type: String, enum: ['pass', 'hold'], default: 'pass' },
    // Evidence photos, each tagged with the reading it backs (see services/photos.ts). Storage
    // download URLs only — the bytes live in Firebase under inspections/{orgId}/.
    photos: { type: [{ url: { type: String, required: true }, tag: { type: String } }], default: undefined },
    photoPath: { type: String },                    // legacy single-photo field: never written, read-only for old lots
    notes: { type: String },                        // inspector free-text (e.g. reject reason)
  },
  // HACCP incoming-goods inspection trail: who cleared/rejected this lot and when. Grain lands
  // quarantined at receipt and only becomes available once inspected (moisture/foreign-matter recorded).
  inspectedBy: { type: String },
  inspectedByName: { type: String },
  inspectedAt: { type: Date },
  // External lab-report PDFs attached to this lot at inspection (Firebase Storage download URLs +
  // display name). Optional, additive across re-inspections, capped. See services/photos.ts.
  labReports: { type: [{ url: { type: String, required: true }, name: { type: String } }], default: undefined },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  receivedAt: { type: Date, default: Date.now },
  receivedBy: { type: String, required: true },
  closedReason: { type: String },
  closedBy: { type: String },
}, { timestamps: true })

GrainLotSchema.index({ orgId: 1, rawMaterialId: 1 })
GrainLotSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('GrainLot', GrainLotSchema)
