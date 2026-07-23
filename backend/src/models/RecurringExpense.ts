import mongoose from 'mongoose'

// A recurring expense template (rent, salaries, utilities). It does NOT post anything itself — each
// month it emits ONE editable "expected" draft Expense (status 'draft', source 'recurring') that seeds
// the cash-flow projection until a money role reviews the (possibly edited) amount and Records it. See
// services/recurringExpenses.ts (lazy, idempotent generation). Config-owned by the plant_manager.
const RecurringExpenseSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  label: { type: String, required: true },                 // e.g. "Office rent", "Milling staff salaries"
  categoryKey: { type: String, required: true },           // FK into settings.expenseCategories
  defaultAmount: { type: Number, required: true, min: 0 }, // starting number for each month's draft (editable)
  dayOfMonth: { type: Number, required: true, min: 1, max: 28 }, // expected date within the month
  defaultTiming: { type: String, enum: ['paid', 'due'], default: 'paid' }, // what the draft becomes on Record
  active: { type: Boolean, default: true },                // inactive templates stop emitting drafts
  createdBy: { type: String, required: true },
}, { timestamps: true })

RecurringExpenseSchema.index({ orgId: 1, active: 1 })

export default mongoose.model('RecurringExpense', RecurringExpenseSchema)
