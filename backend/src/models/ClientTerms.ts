import mongoose from 'mongoose'

export const CLIENT_CHANNELS = ['firstclub', 'noice', 'blinkit'] as const
export type ClientChannel = typeof CLIENT_CHANNELS[number]

// Per-client accounts-receivable terms. One row per (org, clientGstin) — mirrors ClientBatchFormat.
// Drives when payment is expected on a dispatch (dueDate = dispatchedAt + paymentTermsDays) and, when
// billingEmail is set + sendReminders is on, whether the client gets an outward reminder digest.
const ClientTermsSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true }, // stable client key (matches ClientSkuMapping/Challan)
  clientName: { type: String },
  shortName: { type: String }, // operator-set display label for dense views (tables/cards) — optional, falls back to clientName
  // The code this client is filed under on OUR tax invoices (C006 / C010 / C016). Their own reference,
  // printed on every invoice we issue them — not derivable from anything we hold, so it is typed once
  // here on Settings > Clients rather than re-entered per invoice.
  customerCode: { type: String, default: null },
  paymentTermsDays: { type: Number, default: 0 }, // net days from dispatch; 0 = due on dispatch
  // How long this client ACTUALLY takes to pay, in days from dispatch. Drives the Ledger's dates only (when the money
  // should land); the agreed paymentTermsDays still decides reminders, digests and B2B Billing. null = use the terms.
  actualPaymentDays: { type: Number, default: null, min: 0, max: 365 },
  billingEmail: { type: String },                 // where outward AR reminders go (optional)
  sendReminders: { type: Boolean, default: false }, // opt-in to emailing THIS client dunning digests
  // B2B sales channel this client bills under (B2B Billing register). Brand, not legal entity: Moksh → noice,
  // Zomato Hyperpure → blinkit. null = untagged, shown as "Untagged" so it can't silently drop out of a total.
  channel: { type: String, enum: [...CLIENT_CHANNELS, null], default: null },
  // Dispatch (and PO expiry) = the PO's own date + this many days, ALWAYS, for this client's new Sales
  // Orders; null = no rule (parsed / hand-entered dates). See services/clientPoDates.
  dispatchDaysFromPoDate: { type: Number, default: null, min: 0, max: 60 },
  // Registered address, printed on credit notes we issue to this client (D19). Captured from their first debit
  // note at confirmation; a human may correct it. Also the FALLBACK buyer address on our tax invoices — the
  // billing address printed on the PO itself wins (sourcePos.billingAddress, services/invoiceIssue.ts).
  address: { type: String },
  // Printed on the tax invoices we issue this client. Place of supply is a GST field — it decides
  // whether the invoice is CGST+SGST or IGST — so it is entered deliberately rather than guessed from
  // the address, which is free text people format however they like.
  placeOfSupply: { type: String },
  stateName: { type: String },
  pin: { type: String },
  // What this client pays on (B2B payments spec, D4): 'invoice' = our invoice value (Noice), 'grn' = the value its
  // GRN accepted (Hyperpure, Blinkit, Firstclub). null = by channel — noice pays on invoice, everyone else on GRN.
  paymentBasis: { type: String, enum: ['invoice', 'grn', null], default: null },
  createdBy: { type: String },
}, { timestamps: true })

ClientTermsSchema.index({ orgId: 1, clientGstin: 1 }, { unique: true })

export default mongoose.model('ClientTerms', ClientTermsSchema)
