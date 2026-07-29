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
    // Full numeric reading set for the detailed grain inward inspection, keyed by the parameter keys
    // in constants/qualityParameters.ts (grain_inspection stage): broken, damaged, weevilled,
    // admixture, discoloured, chalky, immature, bulkDensity, liveInsects, deadInsects, gluten — plus
    // moisture/foreignMatter mirrored here so the conformance evaluator has one bag to read. Mixed on
    // purpose: adding a parameter is a constants edit, never a schema change.
    readings: { type: mongoose.Schema.Types.Mixed },
    // Qualitative visual checks (yes/no): colour, appearance, webbing, sizeUniformity (uniform vs mixed).
    visual: { type: mongoose.Schema.Types.Mixed },
    odour: { type: String, enum: ['normal', 'musty'] },
    // CO₂ fumigation treatment date (its own field — recorded whether or not a COA is on hand).
    fumigationDate: { type: Date },
    // Supplier Certificate of Analysis, attached when available (Firebase Storage URL + display name).
    coa: { url: { type: String }, name: { type: String } },
    // Parameters the inspector released despite being outside the reviewed limits, plus the required
    // written justification — the same override trail the task-level QC forms keep.
    outOfSpec: { type: [String], default: undefined },
    overrideNote: { type: String },
    result: { type: String, enum: ['pass', 'hold'], default: 'pass' },
    // Evidence photos, each tagged with the reading it backs (see services/photos.ts). Storage
    // download URLs only — the bytes live in Firebase under inspections/{orgId}/.
    photos: { type: [{ url: { type: String, required: true }, tag: { type: String }, dateUnverified: { type: Boolean } }], default: undefined },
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
  // Lot-expiry (best-before). Manually entered printed date wins; else receivedAt + RawMaterial.shelfLifeDays.
  // Unset ⇒ no expiry (existing pre-feature lots; drawable). Expired lots are excluded from draw pools.
  expiresAt: { type: Date },
  receivedBy: { type: String, required: true },
  closedReason: { type: String },
  closedBy: { type: String },
}, { timestamps: true })

GrainLotSchema.index({ orgId: 1, rawMaterialId: 1 })
GrainLotSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('GrainLot', GrainLotSchema)
