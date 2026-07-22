import mongoose from 'mongoose'

// A staff out-of-pocket expense claim. Owned by the submitter; approved by a plant_manager; on
// approval it posts one open payable to the AP ledger (party = the employee) so the payout shows in
// Cash Flow and can be settled — mirroring the repair→payable path. One evolving record per claim:
// send-back returns it to the submitter to fix and resubmit (NOT a spawned sibling), and every
// transition is appended to `history` for the audit trail. `total` is always recomputed server-side
// from the lines — never trusted from the request body. ₹ is visible to the submitter (their own
// money) and to plant_manager; no one else can read a claim (self-scoped queries at the route layer).

const ReceiptSchema = new mongoose.Schema({
  url: { type: String, required: true },              // Firebase Storage download URL (client-uploaded)
  uploadedAt: { type: Date, default: Date.now },
  by: { type: String },                                // uid of uploader
}, { _id: false })

// One expense line. `categoryLabel` is snapshotted at submit time so a later rename of the org's
// category config never rewrites history; `categoryKey` is retained so future per-category expense
// reports aggregate cleanly. Each line must carry ≥1 receipt OR the noReceipt escape hatch + reason
// (enforced at the route on submit/resubmit).
const LineSchema = new mongoose.Schema({
  categoryKey: { type: String, required: true },
  categoryLabel: { type: String, required: true },
  description: { type: String, default: '' },
  amount: { type: Number, required: true, min: 0 },
  expenseDate: { type: Date, required: true },
  receipts: { type: [ReceiptSchema], default: [] },
  noReceipt: { type: Boolean, default: false },
  noReceiptReason: { type: String, default: '' },
}, { _id: false })

// Append-only audit event. `note` carries the send-back / reject reason or the payout method.
const HistorySchema = new mongoose.Schema({
  event: {
    type: String,
    enum: ['submitted', 'sent_back', 'resubmitted', 'approved', 'rejected', 'paid', 'withdrawn'],
    required: true,
  },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

const ReimbursementClaimSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  submittedBy: { type: String, required: true, index: true },  // uid — the claim owner
  submittedByName: { type: String, default: '' },
  status: {
    type: String,
    enum: ['draft', 'submitted', 'needs_info', 'approved', 'rejected', 'paid', 'withdrawn'],
    default: 'draft',
    index: true,
  },
  lines: { type: [LineSchema], default: [] },
  total: { type: Number, default: 0 },                 // server-recomputed Σ line amounts
  history: { type: [HistorySchema], default: [] },
  sendBackReason: { type: String, default: '' },       // last send-back reason
  rejectReason: { type: String, default: '' },
  decidedBy: { type: String },                          // last approve/reject actor (uid)
  decidedByName: { type: String },
  decidedAt: { type: Date },
  payoutMethod: { type: String, enum: ['cash', 'bank', 'payroll', ''], default: '' },
  paidAt: { type: Date },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ReimbursementClaimSchema.index({ orgId: 1, submittedBy: 1, status: 1 })
ReimbursementClaimSchema.index({ orgId: 1, status: 1, updatedAt: -1 })

export default mongoose.model('ReimbursementClaim', ReimbursementClaimSchema)
