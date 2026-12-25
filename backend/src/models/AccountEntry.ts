import mongoose from 'mongoose'

// Lightweight operational AR/AP ledger entry (NOT a book of record). One row per source document,
// keyed idempotently by (orgId, source.kind, source.id). status: AR open→settled; AP committed→open→settled.
const AccountEntrySchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['receivable', 'payable'], required: true },
  party: { gstin: String, name: String },
  source: {
    kind: { type: String, enum: ['challan', 'material_po', 'repair', 'reimbursement', 'expense', 'grn_credit', 'credit_note', 'imported_invoice'], required: true },
    id: { type: mongoose.Schema.Types.ObjectId, required: true },
    ref: String, // challanNo / poNumber / invoice no. (imported_invoice) — for drill-back + display
  },
  // The bill a credit is set off against (credit_note only). For a client debit note this is the bill their
  // deduction LANDED on — not the invoice the credit note cites for GST (spec D7: MS0750 vs MS0826).
  appliesTo: { invoiceNo: String, challanId: mongoose.Schema.Types.ObjectId },
  // A credit set off against several bills (FirstClub DN-03366 over four invoices), each with its part. When present,
  // the parts — not appliesTo — say where the credit lands. Absent for the usual one-bill credit.
  appliesSplit: { type: [{ _id: false, invoiceNo: String, challanId: mongoose.Schema.Types.ObjectId, amount: Number }], default: undefined },
  amount: { type: Number, default: 0 },     // ₹ incl GST, snapshot at event time
  issuedAt: { type: Date },                  // dispatch date (AR) / receipt date (AP, once received)
  termsDays: { type: Number, default: 0 },
  dueDate: { type: Date },                    // null while an AP entry is 'committed'
  status: { type: String, enum: ['committed', 'open', 'settled', 'cancelled'], default: 'open' },
  settledAt: Date, settledBy: String, note: String,
  lastReminderAt: Date, reminderCount: { type: Number, default: 0 }, // client dunning (outward, AR)
  createdBy: String,
}, { timestamps: true })

AccountEntrySchema.index({ orgId: 1, 'source.kind': 1, 'source.id': 1 }, { unique: true })
AccountEntrySchema.index({ orgId: 1, type: 1, status: 1, dueDate: 1 })

export default mongoose.model('AccountEntry', AccountEntrySchema)
