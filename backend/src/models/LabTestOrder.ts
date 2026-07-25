import mongoose from 'mongoose'

// A request to COMMISSION independent lab reports — itemized (a line per report), costed, approved
// per item by a plant_manager, then handed to the expense flow to pay for. Distinct from
// ExternalLabTest (the uploaded report that arrives AFTER the test is run) and from MaterialPO (a
// vendor/GRN stock order). See docs/superpowers/specs/2026-07-25-lab-test-order-flow-design.md.
//
// Item lifecycle: pending → approved | rejected | rework. A `rework` item returns to the requestor,
// who edits it back to `pending`. The ORDER resolves when no item is pending/rework: ≥1 approved →
// status 'approved' (spawns ONE expense draft for the approved total); all rejected → 'rejected'.

const FileSchema = new mongoose.Schema({
  url: { type: String, required: true },
  name: { type: String, default: '' },
}, { _id: false })

const ItemSchema = new mongoose.Schema({
  products: { type: [String], default: [] },            // productKeys this report will cover
  description: { type: String, default: '' },           // test type / lab / scope
  cost: { type: Number, default: 0 },                   // ₹ — quoted cost of this report
  status: { type: String, enum: ['pending', 'approved', 'rework', 'rejected'], default: 'pending' },
  reviewReason: { type: String, default: '' },          // rework / reject reason (shown to requestor)
  decidedBy: { type: String, default: '' },
  decidedByName: { type: String, default: '' },
  decidedAt: { type: Date },
})

const TimelineSchema = new mongoose.Schema({
  event: {
    type: String,
    enum: ['raised', 'item_approved', 'item_rework', 'item_rejected', 'item_resubmitted',
      'approved', 'rejected', 'cancelled', 'expense_created', 'reminder_sent'],
    required: true,
  },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

const LabTestOrderSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  status: { type: String, enum: ['open', 'approved', 'rejected', 'cancelled'], default: 'open', index: true },
  requestedBy: { type: String, required: true },
  requestedByName: { type: String, default: '' },
  requestedAt: { type: Date, required: true },
  notes: { type: String, default: '' },
  quotationFiles: { type: [FileSchema], default: [] },  // optional, stored as-is (no parse)
  items: { type: [ItemSchema], default: [] },
  // Rollup, set when the order resolves.
  approvedAt: { type: Date },
  approvedTotal: { type: Number, default: 0 },
  // Handoff — the auto-created draft Expense the requestor files. `expenseId` present + its status
  // still 'draft' = the order's expense is unfiled (drives the dunning).
  expenseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Expense' },
  lastReminderAt: { type: Date },
  timeline: { type: [TimelineSchema], default: [] },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

LabTestOrderSchema.index({ orgId: 1, status: 1, requestedAt: -1 })
LabTestOrderSchema.index({ orgId: 1, requestedBy: 1, requestedAt: -1 })
// Dunning sweep: approved orders awaiting an expense filing.
LabTestOrderSchema.index({ orgId: 1, status: 1, approvedAt: 1 })

export default mongoose.model('LabTestOrder', LabTestOrderSchema)
