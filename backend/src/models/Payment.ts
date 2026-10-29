import mongoose, { Schema } from 'mongoose'

// What a client paid, one row per UTR (spec docs/superpowers/specs/2026-10-25-b2b-payments-design.md, D3). Its
// lines say which invoice each part of the money settles; an invoice's "paid" is the sum of its CONFIRMED lines over
// every payment, so part payments add up. Nothing counts until a plant manager or accountant confirms (D1, D2).
//
// Sources: a client's payment advice (Noice via Zoho, Hyperpure/Blinkit via Eternal), a bank credit (Firstclub sends
// no advice), a hand entry, or the old invoice sheet's received columns (backfilled once, D17).

export const PAYMENT_SOURCES = ['zoho_advice', 'eternal_advice', 'bank', 'manual', 'sheet'] as const
export type PaymentSource = typeof PAYMENT_SOURCES[number]
export const PAYMENT_STATUSES = ['awaiting', 'confirmed', 'parked', 'dismissed'] as const

const LineSchema = new Schema({
  // As printed on the advice — kept verbatim so a typo is visible next to the invoice it was matched to.
  rawInvoiceNo: { type: String, default: null },
  rawInvoiceDate: { type: String, default: null },      // their booking date; never used to match (spec §2)
  rawBillAmount: { type: Number, default: null },       // Noice "Bill Amount" (invoice − TDS) / Eternal "Total Amount" (GRN value)
  rawBase: { type: Number, default: null },             // Eternal "Base Value"
  rawGst: { type: Number, default: null },
  rawTds: { type: Number, default: null },              // Eternal "TDS Deducted"; Noice never prints it
  amount: { type: Number, required: true },             // the money this line settles (Noice "Payment Amount" / Eternal "Net Payable")
  // TDS the client withheld on this invoice, fixed at confirmation: Eternal's printed figure, else 0.1% of the
  // taxable value of what the client pays on (D5). Summed by quarter for Form 26AS.
  tds: { type: Number, default: null },
  // The invoice it settles: an MFlow dispatch, or an invoice imported from the old sheet / a PDF. null = unmatched.
  invoice: {
    kind: { type: String, enum: ['challan', 'imported'], default: null },
    id: { type: Schema.Types.ObjectId, default: null },
    invoiceNo: { type: String, default: null },
    clientGstin: { type: String, default: null },
  },
  suggestedBy: { type: String, enum: ['number+amount', 'number', 'amount', 'manual', 'sheet', null], default: null },
  // D10: a short line whose shortfall a person pointed at one of the client's credit notes (the deduction landed on
  // this bill, not the one the debit note cites).
  creditNoteId: { type: Schema.Types.ObjectId, default: null },
}, { _id: true })

const PaymentSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  source: { type: String, enum: PAYMENT_SOURCES, required: true },
  status: { type: String, enum: PAYMENT_STATUSES, default: 'awaiting' },
  parkReason: { type: String, default: null },
  payerName: { type: String, default: null },
  // Which client set this payment belongs to — every GSTIN its lines may land on (Eternal pays for three entities).
  clientGstins: { type: [String], default: [] },
  channel: { type: String, default: null },             // noice / blinkit / firstclub — the payer, for filtering
  utr: { type: String, default: null },                 // normalised, upper-case, no spaces
  paymentNo: { type: String, default: null },           // Zoho "Payment#"
  paidOn: { type: String, default: null },              // YYYY-MM-DD (IST calendar day)
  amount: { type: Number, required: true },
  fileUrl: { type: String, default: null },
  fileHash: { type: String, default: null },
  pdf: { type: Buffer, select: false },                 // the advice itself, for re-reading a parked one
  emailId: { type: String, default: null },
  emailSubject: { type: String, default: null },
  // A bank credit this payment IS (source 'bank') or was seen as (an advice cross-checked against a statement, D12).
  // Statement lines have no id of their own and a re-upload replaces them, so the link is the UTR (above) — this is
  // a snapshot of the line for display.
  bankLine: {
    statementId: { type: Schema.Types.ObjectId, default: null },
    date: { type: String, default: null },
    description: { type: String, default: null },
    amount: { type: Number, default: null },
  },
  lines: { type: [LineSchema], default: [] },
  // Notes the client set off against this payment (Eternal's "Credit Note/Debit Note Adjusted"): the lines are paid in
  // full and these came off the total, so Σ lines − deductionTotal = amount.
  deductions: { type: [new Schema({
    ref: { type: String, default: null }, invoiceRef: { type: String, default: null }, date: { type: String, default: null },
    description: { type: String, default: null }, amount: { type: Number, required: true },
  }, { _id: false })], default: [] },
  deductionTotal: { type: Number, default: null },
  confirmedBy: { type: String, default: null },
  confirmedByName: { type: String, default: null },
  confirmedAt: { type: Date, default: null },
  dismissedReason: { type: String, default: null },
  createdBy: { type: String, default: null },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

// One payment per UTR (D15). A sheet row with no UTR, or a parked unreadable advice, has none.
PaymentSchema.index({ orgId: 1, utr: 1 }, { unique: true, partialFilterExpression: { utr: { $type: 'string' } } })
PaymentSchema.index({ orgId: 1, fileHash: 1 })
PaymentSchema.index({ orgId: 1, status: 1, paidOn: -1 })
PaymentSchema.index({ orgId: 1, 'lines.invoice.id': 1 })

export default mongoose.model('Payment', PaymentSchema)
