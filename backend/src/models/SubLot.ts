import mongoose from 'mongoose'

const SubLotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: false, index: true },
  index: { type: Number, required: true },
  // Sievers enter kg directly now. `drumCount` is legacy (kept for old lots); accounting reads `kg`
  // and falls back to drumCount × kgPerDrum via services/subLotKg.ts.
  kg: { type: Number },
  drumCount: { type: Number },
  quality: { type: String, enum: ['normal', 'coarse', 'fine'], required: true },
  // Choker (byproduct) collected while sieving THIS sub-lot — entered per sub-lot now, not once per run.
  // Run total = sum across the run's sub-lots (still surfaced in the sieve completionData for reconciliation).
  chokerKg: { type: Number, default: 0 },
  notes: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'released', 'held'], default: 'pending' },
  // W2: intermediate flour is only drawable by fill once its run passed the QM moisture gate
  // (qm_flour_moisture_test). New lots start false and flip true on QC pass; the draw/availability
  // filter treats MISSING (pre-W2 lots) as available (qcPassed !== false), so existing stock isn't stranded.
  qcPassed: { type: Boolean, default: false },
  // Lot-expiry (best-before) for this intermediate-flour sub-lot: createdAt + ProductConfig.shelfLifeDays,
  // stamped at creation. Unset ⇒ no expiry (variety has no shelf life configured, or a pre-feature lot).
  // Expired sub-lots are excluded from the flour draw pool so the fill/pack gate 409s on them.
  expiresAt: { type: Date },
  createdBy: { type: String, required: true },
  // --- plan-driven flour (job-less) fields ---
  variety: { type: String, index: true },              // grainVariety; direct on the lot, no job join
  grainLotId: { type: mongoose.Schema.Types.ObjectId, ref: 'GrainLot' },
  grainUsedKg: { type: Number },                        // mass-balance: grain in
  // Full per-lot breakdown when the run drew from more than one grain lot (the primary lot ran short
  // mid-run and the miller topped up from another) — grainLotId/grainUsedKg above stay as the primary
  // lot + total for every existing reader; this is additive traceability only, unset for the common
  // single-lot case.
  grainLotAllocations: { type: [{ lotId: String, kg: Number, _id: false }], default: undefined },
  plannedForDay: { type: String },                      // IST yyyy-mm-dd this was milled toward (advisory)
  // QM release/hold of a day-variety group (Task 9): moisturePct is the reading the QM took at release
  // time (optional — no natural home elsewhere on this schema); holdReason is the QM's note when a
  // group is held back from the pool (mirrors ProductionJob.holdReason's naming for the job-level hold).
  moisturePct: { type: Number },
  holdReason: { type: String },
  // Attribution for the group-keyed QC verdict — a food-safety decision, same pattern as
  // reversedBy/reversedAt (Task 8's correction path) and ProductionJob.heldByTask.
  releasedBy: { type: String },
  releasedAt: { type: Date },
  heldBy: { type: String },
  heldAt: { type: Date },
  // PSD (particle-size distribution) reading for this day-variety group (Phase 3): entered any time up
  // to expiresAt, independent of release/hold state — see services/production.ts setGroupPsd. A stray
  // fraction fail is the QM's call (like moisturePct), not an auto-hold.
  psd: {
    psdResult: { type: String, enum: ['pass', 'fail', 'not_tested'] },
    fractions: { type: mongoose.Schema.Types.Mixed },
    totalRecovery: { type: Number },
    reason: { type: String },
    enteredBy: { type: String },
    enteredAt: { type: Date },
  },
  // Consumption-time grain check (flagged, not a hard gate): the siever's odour/visual read on the
  // grain actually milled for THIS run, distinct from the lot-level receipt inspection on GrainLot.
  grainCondition: {
    odourOk: { type: Boolean },
    visualOk: { type: Boolean },
    note: { type: String },
  },
  // --- physical-count reconciliation (stopgap for the phantom-inventory adoption gap) ---
  // Cumulative kg written down on THIS lot when a manager reconciles book on-hand to a physical count.
  // Effective produced = subLotKg(...) − writeOffKg (floored at 0). Targets specific (oldest) lots so a
  // write-down never zeroes the fresh pool. Reversible by clearing the field. See services/reconcileStock.ts.
  writeOffKg: { type: Number, default: 0 },
  writeOffReason: { type: String },
  writeOffBy: { type: String },
  writeOffAt: { type: Date },
  // --- append-only correction fields ---
  reversedAt: { type: Date },
  reversedBy: { type: String },
  correctionOf: { type: mongoose.Schema.Types.ObjectId, ref: 'SubLot' },
}, { timestamps: true })

SubLotSchema.index({ orgId: 1, jobId: 1, index: 1 })
SubLotSchema.index({ orgId: 1, variety: 1, plannedForDay: 1 })

export default mongoose.model('SubLot', SubLotSchema)
