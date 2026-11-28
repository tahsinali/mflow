import { Schema, model } from 'mongoose'

// A credit note WE issue against a client's debit note (GSTR-1 Table 9B). One row per debit note, born at
// intake (status 'awaiting_confirmation', or 'parked' when it could not be read/trusted) and only numbered
// when a human confirms it — so an unconfirmed row burns no CN number. Design + decisions (D1–D21):
// docs/superpowers/specs/2026-10-06-credit-note-automation-design.md.
//
// Money comes from THEIR debit note (D6): they have already deducted that exact figure from a payment.
// HSN + clientSku come from OUR challan line, attached at confirmation (slice 2).

// One credited line as printed on the debit note. qty-0 padding lines are dropped at parse (§3a Finding 4).
const DebitNoteLineSchema = new Schema({
  description: { type: String, required: true },
  packSizeGrams: { type: Number, default: null },   // parsePackSize(description) — joins to ClientSkuMapping
  clientSku: { type: String, default: null },       // resolved from packSizeGrams when exactly one SKU fits
  units: { type: Number, required: true },
  rate: { type: Number, required: true },           // ex-GST ₹/unit as printed — equals our unitSellPrice (D21)
  amount: { type: Number, required: true },         // their rounded line amount (ex-GST)
}, { _id: false })

const TaxRowSchema = new Schema({
  kind: { type: String, enum: ['cgst', 'sgst', 'igst'], required: true },
  rate: { type: Number, required: true },
  amount: { type: Number, required: true },
}, { _id: false })

const AppliedBillSchema = new Schema({
  invoiceNo: { type: String, required: true },      // OUR bill the deduction landed on (D7) — e.g. MS0826
  billDate: { type: Date, default: null },
  billAmount: { type: Number, default: null },
  amount: { type: Number, required: true },         // the part of this credit set off against that bill
  challanId: { type: Schema.Types.ObjectId, ref: 'Challan', default: null },
}, { _id: false })

// One line of the ISSUED credit note — snapshotted at confirmation and never recomputed (D13). Money is the
// debit note's (D6); identity (sku/label/hsn) is our challan line's.
const CreditNoteLineSchema = new Schema({
  clientSku: { type: String, default: null },
  productLabel: { type: String, required: true },
  hsn: { type: String, default: null },             // always set on a GST note (confirm refuses without); none on a non-GST one
  units: { type: Number, required: true },
  rate: { type: Number, required: true },           // ex-GST, as on the debit note
  gstRate: { type: Number, required: true },        // from the debit note's tax rows (D9)
  taxable: { type: Number, required: true },
  cgst: { type: Number, default: 0 }, sgst: { type: Number, default: 0 }, igst: { type: Number, default: 0 },
  invoiceRate: { type: Number, default: null },     // our challan's unitSellPrice — D21 audit trail
}, { _id: false })

const CreditNoteSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, default: null },     // null only on a parked row we could not read
  clientName: { type: String, default: null },
  isTest: { type: Boolean, default: false },        // set explicitly from org mode at intake (CLAUDE.md footgun)
  // 'non_gst': the debit note carried no GST (FirstClub's monthly promotion discount). Answered with a non-GST
  // credit note in its own FCN series — it never enters the GSTR-1 schedule or the GST deadline alarms.
  kind: { type: String, enum: ['gst', 'non_gst'], default: 'gst' },

  debitNote: {
    number: { type: String, default: null },        // 'MBF-DN787921' — the dedupe key (with orgId)
    date: { type: Date, default: null },
    referenceNumber: { type: String, default: null },
    discrepancyType: { type: String, default: null }, // info only, often absent (D9, Finding 5)
    grnNo: { type: String, default: null },           // audit only — nothing in MFlow keys on it (Finding 3)
    poNo: { type: String, default: null },            // the primary route to our invoice (§2 rank 2)
    claimedInvoiceNo: { type: String, default: null }, // usually blank on their document (Finding 3)
    issuer: { name: String, gstin: String, address: String },    // their registered identity (D19)
    recipient: { name: String, gstin: String },                  // must be US
    lines: { type: [DebitNoteLineSchema], default: [] },
    taxRows: { type: [TaxRowSchema], default: [] },              // zero-rate noise rows dropped (Finding 6)
    taxable: { type: Number, default: null },
    adjustment: { type: Number, default: null },     // a printed rounding row, e.g. +0.47
    total: { type: Number, default: null },
    appliedBills: { type: [AppliedBillSchema], default: [] },    // D7: the AR application
    fileHash: { type: String, default: null },
    pdf: { type: Buffer, default: null, select: false },          // the original, ~30KB; kept for audit
    source: { type: String, enum: ['inbound_email', 'upload'], default: 'inbound_email' },
    emailId: { type: String, default: null },
    emailSubject: { type: String, default: null },
  },

  // Why a row is parked (status 'parked'): it reached us but is not trustworthy enough to confirm from.
  parkReason: { type: String, default: null },

  // ---- set at confirmation (slice 2) ----
  challanId: { type: Schema.Types.ObjectId, ref: 'Challan', default: null },  // D7: the GST reference
  // …or, for an invoice made outside MFlow (the old invoice sheet), that ImportedInvoice. Exactly one of the two.
  importedInvoiceId: { type: Schema.Types.ObjectId, ref: 'ImportedInvoice', default: null },
  invoiceNo: { type: String, default: null },
  // A non-GST note can come off an invoice to the same company's other GSTIN (FirstClub BLR's note, HYD's invoice);
  // that registration's receivable is the one it reduces. null = the note's own clientGstin.
  invoiceClientGstin: { type: String, default: null },
  invoiceDate: { type: Date, default: null },
  suggestedBy: { type: String, enum: ['invoice_no', 'po_no', 'amount_fit', null], default: null },
  // Snapshot at confirmation (D13): the PDF renders from these, never from live Company Profile / ClientTerms.
  seller: { legalName: String, gstin: String, address: String },
  party: { name: String, gstin: String, address: String },
  gstMode: { type: String, enum: ['intra', 'inter', null], default: null },
  lines: { type: [CreditNoteLineSchema], default: [] },
  totals: { taxable: Number, cgst: Number, sgst: Number, igst: Number, adjustment: Number, total: Number },
  confirmingAt: { type: Date, default: null },      // short-lived lock so two confirmers can't both burn a number
  creditNoteNo: { type: String, default: null },
  creditNoteDate: { type: Date, default: null },
  confirmedBy: { type: String, default: null },
  confirmedByName: { type: String, default: null },
  confirmedAt: { type: Date, default: null },
  rejectedBy: { type: String, default: null },
  rejectedByName: { type: String, default: null },
  rejectedAt: { type: Date, default: null },
  rejectReason: { type: String, default: null },

  // ---- set at export (slice 3) — the freeze is firstExportedAt != null (D15) ----
  firstExportedAt: { type: Date, default: null },
  firstExportedBy: { type: String, default: null },
  exportCount: { type: Number, default: 0 },

  status: {
    type: String,
    enum: ['parked', 'awaiting_confirmation', 'confirmed', 'exported', 'rejected'],
    required: true,
  },
}, { timestamps: true })

// A re-forwarded notification must never double-credit: one row per (org, debit note number)…
CreditNoteSchema.index({ orgId: 1, 'debitNote.number': 1 }, { unique: true, partialFilterExpression: { 'debitNote.number': { $type: 'string' } } })
// …and per (org, file bytes), so a parked row's retry-by-upload also lands on the same document.
CreditNoteSchema.index({ orgId: 1, 'debitNote.fileHash': 1 })
CreditNoteSchema.index({ orgId: 1, status: 1 })
CreditNoteSchema.index({ orgId: 1, creditNoteNo: 1 }, { unique: true, partialFilterExpression: { creditNoteNo: { $type: 'string' } } })

export default model('CreditNote', CreditNoteSchema)
