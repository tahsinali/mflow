import mongoose from 'mongoose'

// Hand-entered / persisted figures for the detailed P&L (services/pnl.ts). One doc per (orgId, month).
//
// `overrides` is a nested map lineKey → channelKey → ₹. A saved value REPLACES that cell's
// engine-computed base in the report (what the user typed in Actuals mode is the truth). Manual
// lines (Wastage, Channel Margin, Free Samples, Performance Marketing) have base 0, so their
// override IS the value. What-if edits are ephemeral (client-side) and never reach here.
//
// Config-like reference data, not operational job output: `isTest` defaults false and "Purge test
// data" never touches it (services/testData.ts only clears test jobs + their children).
const MisOverrideSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  month: { type: String, required: true },   // 'YYYY-MM' (IST)
  // { [lineKey]: { [channelKey]: number } } — Mixed so channel keys (clientGstin strings) are dynamic.
  overrides: { type: mongoose.Schema.Types.Mixed, default: {} },
  // Opt-in, per month: fold the month's unlogged bank spend into the cost lines (see services/pnl.ts).
  // Off by default — the adjustment is an estimate derived from a bank statement, so it only enters
  // the P&L when someone explicitly pulls it in for that month, and it can be pulled back out.
  unloggedApplied: { type: Boolean, default: false },
  unloggedAppliedAt: { type: Date, default: null },
  unloggedAppliedBy: { type: String, default: '' },
  isTest: { type: Boolean, default: false },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

// One override doc per org-month; upserts key on this.
MisOverrideSchema.index({ orgId: 1, month: 1 }, { unique: true })

export default mongoose.model('MisOverride', MisOverrideSchema)
