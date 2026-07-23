import RecurringExpense from '../models/RecurringExpense'
import Expense from '../models/Expense'
import Organization from '../models/Organization'

// Lazy, idempotent generation of the monthly "expected" drafts from recurring templates. For each
// active template we ensure exactly ONE draft Expense per (orgId, recurringId, recurringMonth), keyed
// via an upsert with $setOnInsert so repeated reads never duplicate. Drafts are status 'draft',
// source 'recurring' — they seed the projection but post nothing until a money role Records them.

// current IST month as 'YYYY-MM' (the app runs on Asia/Kolkata).
export function istMonth(d: Date): string {
  const s = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) // YYYY-MM-DD
  return s.slice(0, 7)
}

// Ensure this month's drafts exist for every active template, then return the month's recurring drafts.
export async function ensureMonthlyDrafts(orgId: string, month: string): Promise<any[]> {
  const templates = await RecurringExpense.find({ orgId, active: true }).lean() as any[]
  if (templates.length) {
    const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories settings.mode').lean() as any
    const cats = (org?.settings?.expenseCategories ?? []) as any[]
    const labelOf = (k: string) => cats.find(c => c.key === k)?.label ?? k
    const isTest = org?.settings?.mode === 'pilot'
    for (const t of templates) {
      const dd = String(Math.min(Math.max(Number(t.dayOfMonth) || 1, 1), 28)).padStart(2, '0')
      const expenseDate = new Date(`${month}-${dd}T00:00:00.000Z`)
      const line = {
        categoryKey: t.categoryKey, categoryLabel: labelOf(t.categoryKey), description: t.label,
        amount: t.defaultAmount, expenseDate, receipts: [], noReceipt: false, noReceiptReason: '',
      }
      await Expense.findOneAndUpdate(
        { orgId, recurringId: t._id, recurringMonth: month },
        { $setOnInsert: {
            orgId, loggedBy: t.createdBy, loggedByName: '',
            payee: '', purpose: t.label, paidVia: '',
            paymentTiming: t.defaultTiming || 'paid',
            dueDate: t.defaultTiming === 'due' ? expenseDate : null,
            source: 'recurring', recurringId: t._id, recurringMonth: month,
            status: 'draft', lines: [line], total: Number(t.defaultAmount) || 0, history: [],
            isTest, createdBy: t.createdBy,
          } },
        { upsert: true, setDefaultsOnInsert: true },
      )
    }
  }
  return Expense.find({ orgId, source: 'recurring', status: 'draft', recurringMonth: month })
    .sort({ 'lines.0.expenseDate': 1 }).lean()
}

// Expected drafts across a set of months (current + horizon) as projection inputs {amount, date}.
export async function expectedDraftOutflows(orgId: string, months: string[]): Promise<{ amount: number; date: Date }[]> {
  for (const m of months) await ensureMonthlyDrafts(orgId, m)
  const drafts = await Expense.find({ orgId, source: 'recurring', status: 'draft', recurringMonth: { $in: months } })
    .select('total lines').lean() as any[]
  return drafts.map(d => ({
    amount: Number(d.total) || 0,
    date: d.lines?.[0]?.expenseDate ? new Date(d.lines[0].expenseDate) : new Date(),
  }))
}
