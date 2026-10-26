import mongoose from 'mongoose'

// Cash advanced to a worker against future wages, and its recovery.
//
// AN ADVANCE IS NOT AN EXPENSE. The wage is the cost; the advance is that same money paid early.
// Booking both would double the mill's labour cost — a second, independent way to double-count
// alongside the MIS/Expense hazard in the design doc. Model it as a receivable from the employee
// that nets against the payroll payable at close: labour cost stays `earned − deduction + otPay`,
// and only the cash settlement changes.
//
// Recovery happens at each month close, drawn down against `outstanding`. Two validations are
// load-bearing at close — a recovery may never exceed the outstanding balance, and may never take a
// worker's net pay below zero.
//
// A RECOVERY PLAN (asked for 2026-10-26: "10k paid on 10 Oct, 5k from the next salary, 5k from the one
// after"): `installments` equal parts from `startMonth`'s salary on. It is a plan, not an automatic
// deduction — at close the payout sheet PRE-FILLS what the plan says is due (catching up any shortfall
// from earlier months) and the person can still change it. An advance with no `startMonth` was
// recorded before plans existed and stays fully manual (nothing pre-filled) until someone gives it one.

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
  status: { type: String, enum: ['outstanding', 'cleared', 'written_off', 'void'], default: 'outstanding', index: true },
  recoveries: { type: [RecoverySchema], default: [] },

  note: { type: String, default: '' },
  installments: { type: Number, default: 1, min: 1, max: 24 },
  startMonth: { type: String, default: null },   // 'YYYY-MM' — the first salary month it is recovered from

  // Recorded by mistake and removed — only while nothing has been recovered. Kept (not deleted) so the
  // money trail stays readable; every query on 'outstanding' / 'cleared' already leaves it out.
  voidReason: { type: String, default: '' },
  voidedBy: { type: String },
  voidedByName: { type: String, default: '' },
  voidedAt: { type: Date },
  // Who changed what — an advance is money, so a correction is never silent.
  history: { type: [new mongoose.Schema({
    action: { type: String, enum: ['edited', 'voided'], required: true },
    changes: { type: String, default: '' },
    by: { type: String }, byName: { type: String, default: '' }, at: { type: Date, default: Date.now },
  }, { _id: false })], default: [] },
  isTest: { type: Boolean, default: false },     // master/config-like — outside the test-data purge
  createdBy: { type: String, required: true },
}, { timestamps: true })

// The close-time lookup: what is still owed, oldest advance first (recovered FIFO).
WorkerAdvanceSchema.index({ orgId: 1, userId: 1, status: 1, paidOn: 1 })

export default mongoose.model('WorkerAdvance', WorkerAdvanceSchema)
