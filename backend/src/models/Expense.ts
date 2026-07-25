import mongoose from 'mongoose'

// A business expense: cash that ALREADY left the business account when the team received or
// shipped goods (courier, porter, transport, packing labour, …). Unlike a reimbursement, nobody is
// owed money and no approval gates a payout — the payment already happened. Logging it posts one
// already-SETTLED cash-out to the AP ledger (so it shows in the payables paper trail; a settled entry
// is intentionally ignored by the forward Cash-Flow projection). Verification is post-hoc: a
// plant_manager (and the accounting mailbox) confirm the entry was logged correctly, and may send it
// back for a fix or reject a bad log — which cancels the ledger entry. One evolving record per expense;
// every transition is appended to `history`. `total` is always recomputed server-side from the lines.
// ₹ is visible to the logger (their own entry) and to plant_manager only — self-scoped at the route.

const ReceiptSchema = new mongoose.Schema({
  url: { type: String, required: true },              // Firebase Storage download URL (client-uploaded)
  uploadedAt: { type: Date, default: Date.now },
  by: { type: String },                                // uid of uploader
}, { _id: false })

// One expense line. `categoryLabel` is snapshotted at log time so a later rename of the org's category
// config never rewrites history. Each line must carry ≥1 receipt OR the noReceipt escape hatch +
// reason (enforced at the route on submit/resubmit) — a photo is mandatory for a business-paid expense.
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

// Append-only audit event. `note` carries the send-back / reject reason.
const HistorySchema = new mongoose.Schema({
  event: {
    type: String,
    enum: ['logged', 'sent_back', 'resubmitted', 'verified', 'rejected', 'withdrawn', 'receipt_added'],
    required: true,
  },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

const ExpenseSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  loggedBy: { type: String, required: true, index: true },   // uid — the record owner (a supervisor/manager)
  loggedByName: { type: String, default: '' },
  payee: { type: String, default: '' },                       // who the business paid (courier / transporter / porter)
  purpose: { type: String, default: '' },                     // free text: "inbound receipt of X" / "outbound shipment to Y"
  paidVia: { type: String, enum: ['cash', 'bank', 'upi', 'card', 'other', ''], default: '' },
  // 'paid' = cash already left (posts a settled cash-out). 'due' = owed later (posts an OPEN payable
  // + shows in the forward projection; mark-paid settles it). Only money roles may create 'due'.
  paymentTiming: { type: String, enum: ['paid', 'due'], default: 'paid' },
  dueDate: { type: Date },                                    // when paymentTiming = 'due'
  paidDate: { type: Date },                                   // stamped when a 'due' expense is marked paid
  source: { type: String, enum: ['manual', 'recurring'], default: 'manual' },
  recurringId: { type: mongoose.Schema.Types.ObjectId },      // links a recurring 'expected' draft to its template
  labOrderId: { type: mongoose.Schema.Types.ObjectId },       // links an auto-drafted expense to its LabTestOrder
  recurringMonth: { type: String },                            // 'YYYY-MM' — one draft per (recurringId, month)
  clientGstin: { type: String, default: '' },                 // SP3 hook — direct client-tagged expense
  clientName: { type: String, default: '' },                  // SP3 hook — snapshot alongside clientGstin
  status: {
    type: String,
    enum: ['draft', 'logged', 'needs_info', 'verified', 'rejected', 'withdrawn'],
    default: 'draft',
    index: true,
  },
  lines: { type: [LineSchema], default: [] },
  total: { type: Number, default: 0 },                        // server-recomputed Σ line amounts
  history: { type: [HistorySchema], default: [] },
  sendBackReason: { type: String, default: '' },              // last send-back reason
  rejectReason: { type: String, default: '' },
  decidedBy: { type: String },                                // last verify/reject actor (uid)
  decidedByName: { type: String },
  decidedAt: { type: Date },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ExpenseSchema.index({ orgId: 1, loggedBy: 1, status: 1 })
ExpenseSchema.index({ orgId: 1, status: 1, updatedAt: -1 })

export default mongoose.model('Expense', ExpenseSchema)
