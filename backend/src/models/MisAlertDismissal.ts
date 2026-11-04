import mongoose from 'mongoose'

// A PO taken off the MIS "no GRN" alarm by a person (Tahsin 2026-11-04) — e.g. a cancelled order that will never have a
// GRN. Shared (everyone viewing MIS sees it dismissed) and undoable (Restore deletes it). dispatchesAt: how many
// dispatches the PO had when dismissed — one more later puts it back on the alarm (revenue would be waiting on a GRN).
const MisAlertDismissalSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  kind: { type: String, enum: ['missing_grn'], required: true },
  poNumber: { type: String, required: true },
  clientGstin: { type: String, required: true },
  dispatchesAt: { type: Number, default: 0 },
  dismissedBy: { type: String, required: true },
}, { timestamps: true })

MisAlertDismissalSchema.index({ orgId: 1, kind: 1, poNumber: 1, clientGstin: 1 }, { unique: true })
export default mongoose.model('MisAlertDismissal', MisAlertDismissalSchema)
