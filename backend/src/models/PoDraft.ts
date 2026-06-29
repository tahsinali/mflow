import mongoose from 'mongoose'

// A parsed PO held for human review before jobs are created. Each line carries the determined
// mapping (editable) and, after creation, the resulting jobId.
const PoLineSchema = new mongoose.Schema({
  clientSku: { type: String, required: true },
  description: { type: String },
  qty: { type: Number, required: true },        // units ordered
  unitPrice: { type: Number, default: null },   // per-unit selling price from the PO (null if absent) — drives revenue analytics
  hsn: { type: String },
  gstRate: { type: Number, default: null },     // line GST rate (percent) from the PO tax columns (null if absent) — M6 tax invoice
  // determined / editable mapping fields:
  grainVariety: { type: String, default: null },
  productLabel: { type: String },
  packSizeGrams: { type: Number },
  packForm: { type: String, enum: ['pouch', 'jar', 'carton'], default: 'pouch' },
  productionMode: { type: String, enum: ['in_house', 'outsourced', 'repack'], default: 'in_house' },
  mappingId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClientSkuMapping' },
  isNewSku: { type: Boolean, default: false },  // SKU was new (needs confirmation)
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
}, { _id: false })

// One member PO of a run. A run (PoDraft) aggregates 1..N of these — for the common single-warehouse
// case there is exactly one. Holds the PO's RAW parsed lines so dispatch can later split the combined
// production lot back into a per-warehouse delivery/invoice. The run's top-level `lines` are the
// DETERMINED + aggregated production lines (summed by clientSku across all sourcePos).
const SourcePoSchema = new mongoose.Schema({
  poNumber: { type: String },
  clientGstin: { type: String },
  parsedDispatchDate: { type: Date }, // untrusted date parsed from this PO's PDF (the run guard signal)
  lines: [{
    clientSku: { type: String, required: true },
    description: { type: String },
    qty: { type: Number, required: true },
    unitPrice: { type: Number, default: null },
    hsn: { type: String },
    gstRate: { type: Number, default: null },
  }],
}, { _id: false })

const PoDraftSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  contentHash: { type: String, index: true }, // sha256 of the uploaded file — duplicate guard
  poNumber: { type: String },
  clientName: { type: String },
  clientGstin: { type: String },
  parsedDispatchDate: { type: Date }, // untrusted date parsed from the PDF — run guard signal + review pre-fill, NOT scheduling
  sourcePos: { type: [SourcePoSchema], default: undefined }, // the run's member POs (≥1 once populated); undefined on legacy single-PO drafts
  dispatchTargetDate: { type: Date }, // user-entered in review — the ONLY date that drives scheduling + display
  poExpiryDate: { type: Date },       // user-entered in review — when the PO lapses (drives the expiry sweep)
  rush: { type: Boolean, default: false },
  status: { type: String, enum: ['review', 'created', 'discarded', 'expired', 'completed'], default: 'review' },
  expiredAt: { type: Date },   // set on expiry, cleared on reopen
  recommendation: {            // cached LLM advice (Task 7); stale when stateSignature drifts
    generatedAt: Date,
    stateSignature: String,
    riskLevel: String,
    summary: String,
    actions: [{ text: String, urgency: String }],
  },
  lines: { type: [PoLineSchema], default: [] },
  createdJobIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' }],
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('PoDraft', PoDraftSchema)
