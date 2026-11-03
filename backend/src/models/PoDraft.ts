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
  gstInclusiveRead: { type: Number, default: null }, // the GST-inclusive price the PDF reader took, when services/poPriceGst stored it ex-tax instead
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
  parsedExpiryDate: { type: Date }, // this PO's own printed expiry/validity date, when shown — see poDates.dueDateFromParsed
  parsedPoDate: { type: String },   // the date printed on this PO as its creation date ('YYYY-MM-DD') — base of the client "N days after PO date" rule
  billingAddress: { type: String },  // this PO's buyer "Bill To" / registered address, parsed from the PDF — the invoice's buyer address (Client Setup is the fallback)
  deliveryAddress: { type: String }, // this PO's "Ship To" block, parsed from the PDF — the invoice's ship-to (per member: NOICE's warehouses differ)
  fileUrl: { type: String, default: null },      // this PO's PDF in Storage (po/{orgId}/…), kept 30 days — services/grnFileStore
  fileRemovedAt: { type: Date, default: null },  // set when the 30-day sweep deleted that file
  lines: [{
    clientSku: { type: String, required: true },
    description: { type: String },
    qty: { type: Number, required: true },
    unitPrice: { type: Number, default: null },
    hsn: { type: String },
    gstRate: { type: Number, default: null },
    gstInclusiveRead: { type: Number, default: null },
  }],
}, { _id: false })

// A SUPERSEDED version of one member PO, archived whenever a client revision is applied (an inbound
// "amendment"/"revised" email carrying the same PO number with different lines). The live `sourcePos`
// only ever holds the latest version, so without this the question "what did they change, and when?"
// is unanswerable after the fact — which is exactly how an un-noticed amendment under-shipped an order
// by 253 pouches. Append-only; never read by the production path.
const PoRevisionSchema = new mongoose.Schema({
  poNumber: { type: String },
  revisedAt: { type: Date, default: Date.now },
  appliedBy: { type: String },          // 'inbound-email' or the acting uid
  draftStatus: { type: String },        // the run's status WHEN the revision landed (what was at stake)
  summary: { type: String },            // human one-liner: "846391 216 → 469 units"
  priorDispatchDate: { type: Date },
  priorExpiryDate: { type: Date },
  priorLines: [{
    clientSku: { type: String },
    description: { type: String },
    qty: { type: Number },
    unitPrice: { type: Number, default: null },
    hsn: { type: String },
    gstRate: { type: Number, default: null },
  }],
}, { _id: false })

const PoDraftSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  contentHash: { type: String }, // sha256 of the uploaded file — duplicate guard (see unique index below)
  poNumber: { type: String },
  clientName: { type: String },
  clientGstin: { type: String },
  parsedDispatchDate: { type: Date }, // untrusted date parsed from the PDF — run guard signal + review pre-fill, NOT scheduling
  parsedExpiryDate: { type: Date },   // untrusted PO-expiry date parsed from the PDF — see poDates.dueDateFromParsed
  parsedPoDate: { type: String },     // the PO's own printed creation date ('YYYY-MM-DD'), first member's — see services/clientPoDates
  sourcePos: { type: [SourcePoSchema], default: undefined }, // the run's member POs (≥1 once populated); undefined on legacy single-PO drafts
  revisions: { type: [PoRevisionSchema], default: undefined }, // superseded member-PO versions, newest last (append-only audit of client amendments)
  dispatchTargetDate: { type: Date }, // user-entered in review (or, for inbound-auto POs, derived from the PO's own expiry
                                       // date one day back — see poDates.dueDateFromParsed) — the ONLY date that drives scheduling + display
  poExpiryDate: { type: Date },       // when the PO lapses (drives the expiry sweep) — user-entered in review, or auto-set
                                       // from the parsed PO for inbound-auto POs
  rush: { type: Boolean, default: false },
  // The target date was moved by hand in the PO aggregator (Tahsin 2026-10-21). from = the date the rules had set.
  // While set, the automatic paths (add-to-run earliest date, buffering revision) leave dispatchTargetDate alone.
  targetMoved: { type: new mongoose.Schema({ from: Date, at: Date, by: String }, { _id: false }), default: undefined },
  // Marked "Will not fulfill" in the PO aggregator (Tahsin 2026-11-03): the Task Planner shows it grey and stops planning
  // for it (no red flag, at-risk or shortfall); it still counts as Ordered. Planner-only: the PO stays open elsewhere.
  wontFulfill: { type: new mongoose.Schema({ at: Date, by: String }, { _id: false }), default: undefined },
  // How this draft was started — 'upload' (drag a PDF), 'inbound_email' (auto-forwarded + parsed), or
  // 'manual' (typed from scratch). Provenance only; the review + create flow is identical for all.
  source: { type: String, enum: ['upload', 'inbound_email', 'manual'], default: 'upload' },
  // `buffering` is a pre-review holding state used ONLY by inbound-email automation: the draft waits
  // here (until bufferUntil) so same-client/same-day POs group into one run, then the promotion sweep
  // either creates jobs (all SKUs confirmed + date known) or drops it to `review` for a human.
  status: { type: String, enum: ['buffering', 'review', 'created', 'discarded', 'expired', 'completed'], default: 'review' },
  statusBeforeClose: { type: String },   // review|created when its last PO closed — what a reopen restores
  // When a buffering run's grouping window closes (firstPO + bufferMinutes). The promotion sweep picks
  // up buffering drafts past this instant. Null on non-buffering drafts.
  bufferUntil: { type: Date },
  expiredAt: { type: Date },   // set on expiry, cleared on reopen
  recommendation: {            // cached LLM advice (Task 7); stale when stateSignature drifts
    generatedAt: Date,
    stateSignature: String,
    riskLevel: String,
    summary: String,
    actions: [{ text: String, urgency: String }],
  },
  demandSummary: {             // cached Demand Dashboard narrative; stale when factSignature drifts
    generatedAt: Date,
    factSignature: String,
    text: String,
  },
  lines: { type: [PoLineSchema], default: [] },
  createdJobIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' }],
  createdBy: { type: String, required: true },
}, { timestamps: true })

// The upload route's dedup is read-then-write, which cannot see a sibling request still in flight —
// a user re-uploading after an apparent timeout could create two drafts for one PO. This index is the
// real guard; the route catches E11000 and returns the winning draft. Partial so the many drafts with
// no contentHash (manual/legacy) don't collide with each other on null.
PoDraftSchema.index(
  { orgId: 1, contentHash: 1 },
  { unique: true, partialFilterExpression: { contentHash: { $type: 'string' } } },
)

// Backs GET /po/list — filters by (orgId, status) and sorts by dispatchTargetDate desc. Without this,
// the query falls back to the single-field orgId index and sorts the whole result set in memory, which
// only gets slower as the `completed` archive (the analyzer's default view) grows.
PoDraftSchema.index({ orgId: 1, status: 1, dispatchTargetDate: -1 })

// Member-PO lookups run on every Dispatcher load — buildDispatchHistory bounds its draft fetch by
// `sourcePos.poNumber $in (POs dispatched in the window)`, and the grn-overview route re-queries the
// same way for order lines. A multikey index on the nested field keeps both off a collection scan.
PoDraftSchema.index({ orgId: 1, 'sourcePos.poNumber': 1 })

export default mongoose.model('PoDraft', PoDraftSchema)
