import { Schema, model } from 'mongoose'

const LineSchema = new Schema({
  date: Date, description: { type: String, default: '' }, counterparty: { type: String, default: null },
  direction: { type: String, enum: ['in', 'out'], required: true }, amount: { type: Number, required: true },
  categoryKey: { type: String, default: null }, categoryLabel: { type: String, default: null },
  isTransfer: { type: Boolean, default: false },
  source: { type: String, enum: ['parsed', 'manual'], default: 'parsed' },
  // The source's own Chq/Ref No / UTR / transaction ID, when it has one — a reliable identity for
  // matching this transaction against a future re-upload, independent of counterparty text or index.
  referenceNo: { type: String, default: null },
  // The source's own running/ledger balance after this row, when it has one. Persisted (not just kept
  // in the short-lived parse cache) so that reopening an already-committed file — which skips the AI
  // parse to avoid burning tokens on an identical re-upload — can still correctly re-derive per-month
  // opening/closing balances instead of silently carrying forward whatever was computed the first time.
  balanceAfter: { type: Number, default: null },
}, { _id: false })

const BankStatementSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  month: { type: String, required: true },        // 'YYYY-MM'
  accountLabel: { type: String, required: true },
  openingBalance: { type: Number, default: 0 }, closingBalance: { type: Number, default: 0 },
  status: { type: String, enum: ['draft', 'committed'], default: 'draft' },
  fileUrl: { type: String, default: null }, fileHash: { type: String, default: null },
  lines: { type: [LineSchema], default: [] },
  totalsByCategory: { type: Schema.Types.Mixed, default: {} },  // { in: {catKey: amt}, out: {catKey: amt} }
  uploadedBy: { type: String, required: true },
  // Audit trail for a manual opening/closing-balance correction (a parser miss on the opening balance
  // otherwise breaks the cash-flow tie-out with no way to fix it). Explicit + logged, not silent.
  balancesEditedAt: { type: Date, default: null },
  balancesEditedBy: { type: String, default: null },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

BankStatementSchema.index({ orgId: 1, month: 1, accountLabel: 1 }, { unique: true })
export default model('BankStatement', BankStatementSchema)
