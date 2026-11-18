import mongoose from 'mongoose'

// A tax invoice we issued. The whole document is SNAPSHOTTED here at the moment of issue — seller
// block, buyer block, every line, every total — and the PDF is re-rendered from this and nothing else.
// A document sent to a customer and filed on a GST return must come back identical months later, and
// it would not if it were rebuilt from live masters: a client address edit or a price correction would
// silently rewrite history.
//
// One invoice per challan. The challan records the movement of goods, the invoice records the charge
// for them, and they are raised in the same action — see services/invoiceIssue.
const LineSchema = new mongoose.Schema({
  itemName: String,
  quantity: Number,
  hsn: String,
  upc: String,
  taxableValue: Number,        // per unit, ex-tax
  mrp: Number,
  totalTaxableValue: Number,   // quantity x taxableValue
  gstRate: Number,
}, { _id: false })

const InvoiceSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  invoiceNo: { type: String, required: true },   // MS###### — see assignMsInvoiceNo
  invoiceDate: { type: Date, required: true },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan', index: true },
  poNumber: { type: String, index: true },
  clientGstin: { type: String, index: true },

  seller: { legalName: String, address: String, gstin: String, pan: String, cin: String, phone: String, email: String, website: String },
  buyer: { customerCode: String, name: String, address: String, gstin: String, stateName: String, country: String, pin: String },
  // Where the goods went: the delivery address printed on the PO this invoice bills (its member PO's
  // sourcePos.deliveryAddress), snapshotted like everything else. Absent when the PO printed none.
  shipTo: { address: String },
  // Free text the dispatcher typed when raising the invoice — a delivery address the PO didn't carry,
  // a vehicle number, an instruction — printed as-is under Ship To.
  notes: String,
  stateName: String,
  cityName: String,
  placeOfSupply: String,
  showUpc: { type: Boolean, default: false },
  gstMode: { type: String, enum: ['intra', 'inter'] },
  lines: { type: [LineSchema], default: [] },

  // Totals as printed. Stored rather than recomputed so a later change to the rounding rules can never
  // alter what a issued document says it charged.
  taxableTotal: Number,
  taxTotal: Number,
  invoiceTotal: Number,

  issuedBy: { type: String, required: true },
  isTest: { type: Boolean, default: false },

  // Set when a dispatch was keyed in wrong and corrected IN PLACE, keeping this number. The only
  // sanctioned exception to the snapshot immutability above, and it is narrow: the correction is
  // refused once a GRN has landed, the receivable has moved off 'open', or a later dispatch exists
  // on the PO — see prepareAmend() in services/poInvoiceDispatch.ts. These two fields are the audit
  // trail that says the document was rewritten, and when.
  amendedAt: Date,
  amendedBy: String,

  // Set when the dispatch was undone (its PO cancelled while still safe to undo — services/cancelShipped). The number
  // stays taken, never reused: the PDF prints CANCELLED, and it drops out of every bill and receivable.
  voidedAt: Date,
  voidedBy: String,
}, { timestamps: true })

// An invoice number is a legal identity: never two of the same in one org.
InvoiceSchema.index({ orgId: 1, invoiceNo: 1 }, { unique: true })

export default mongoose.model('Invoice', InvoiceSchema)
