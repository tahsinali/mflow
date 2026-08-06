import mongoose from 'mongoose'

// Cash advanced to a worker against future wages, and its recovery.
//
// AN ADVANCE IS NOT AN EXPENSE. The wage is the cost; the advance is that same money paid early.
// Booking both would double the mill's labour cost — a second, independent way to double-count
// alongside the MIS/Expense hazard in the design doc. Model it as a receivable from the employee
// that nets against the payroll payable at close: labour cost stays `earned − deduction + otPay`,
// and only the cash settlement changes.
//
// Recovery is MANUAL per month (decided 2026-08-06), not an auto-installment schedule: the ops
// manager enters how much to take back at each close, drawn down against `outstanding`. Two
// validations are load-bearing at close — a recovery may never exceed the outstanding balance, and
// may never take a worker's net pay below zero.

const RecoverySchema = new mongoose.Schema({
  month: { type: String, required: true },       // 'YYYY-MM' the recovery was applied in
  amount: { type: Number, required: true, min: 0 },
  payrollMonthId: { type: mongoose.Schema.Types.ObjectId },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
}, { _id: false })

const WorkerAdvanceSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  userId: { type: String, required: true, index: true },
  userName: { type: String, default: '' },

  amount: { type: Number, required: true, min: 0 },
  paidOn: { type: Date, required: true },
  paidVia: { type: String, enum: ['cash', 'bank', 'upi', 'card', 'other'], default: 'cash' },

  // Server-maintained: amount − Σ recoveries. Stored rather than derived so the "what does this
  // worker still owe" query at close is a single indexed read.
  outstanding: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['outstanding', 'cleared', 'written_off'], default: 'outstanding', index: true },
  recoveries: { type: [RecoverySchema], default: [] },

  note: { type: String, default: '' },
  isTest: { type: Boolean, default: false },     // master/config-like — outside the test-data purge
  createdBy: { type: String, required: true },
}, { timestamps: true })

// The close-time lookup: what is still owed, oldest advance first (recovered FIFO).
WorkerAdvanceSchema.index({ orgId: 1, userId: 1, status: 1, paidOn: 1 })

export default mongoose.model('WorkerAdvance', WorkerAdvanceSchema)
