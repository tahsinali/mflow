import mongoose from 'mongoose'
import LabTestOrder from '../models/LabTestOrder'
import Expense from '../models/Expense'
import Organization from '../models/Organization'
import { notifyLabOrderReminder } from './labOrderNotify'

const LAB_CATEGORY = { key: 'lab_tests', label: 'Lab Tests' }
const DAY_MS = 24 * 3600 * 1000

export async function orgIsTest(orgId: string): Promise<boolean> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.mode').lean() as any
  return org?.settings?.mode === 'pilot'
}

// Create the pre-filled DRAFT expense the requestor files after approval — one per order, covering the
// approved items' total. A draft posts NOTHING to the ledger (that happens on submit), so there is no
// AP call here. The quotation (if any) rides along as the line receipt so the draft can be submitted;
// the real lab invoice is attached later via receipt-after-close. Returns the new Expense id.
export async function spawnLabExpenseDraft(params: {
  orgId: string
  order: any                      // the resolved order doc (mongoose)
  approvedItems: { description?: string; products?: string[]; cost?: number }[]
  total: number
  actorUid: string
  actorName: string
  isTest: boolean
}): Promise<mongoose.Types.ObjectId> {
  const { orgId, order, approvedItems, total, actorUid, actorName, isTest } = params
  const shortId = String(order._id).slice(-6)
  const desc = approvedItems
    .map(i => i.description || (i.products ?? []).join(', '))
    .filter(Boolean).join('; ').slice(0, 500)
  const quotation = (order.get('quotationFiles') as any[]) ?? []
  const receipts = quotation.map((f: any) => ({ url: f.url, by: order.get('requestedBy') })).filter((r: any) => r.url)

  const exp = await Expense.create({
    orgId,
    loggedBy: order.get('requestedBy'), loggedByName: order.get('requestedByName') || '',
    payee: '', purpose: `Lab reports · order #${shortId}`, paidVia: '',
    paymentTiming: 'paid',
    source: 'manual',
    labOrderId: order._id,
    status: 'draft',
    lines: [{
      categoryKey: LAB_CATEGORY.key,
      categoryLabel: LAB_CATEGORY.label,
      description: desc,
      amount: Math.round(total * 100) / 100,
      expenseDate: new Date(),
      receipts,
      noReceipt: receipts.length === 0,
      noReceiptReason: receipts.length === 0 ? 'Lab invoice pending' : '',
    }],
    total: Math.round(total * 100) / 100,
    history: [],
    isTest,
    createdBy: actorUid,
  })
  return exp._id as mongoose.Types.ObjectId
}

// The order's expense is "filed" once the requestor has submitted the draft (status past 'draft').
const isFiled = (exp: any) => !!exp && exp.status !== 'draft'

// Dunning: an approved order whose expense is still an unfiled draft, 2+ days after approval → a daily
// email to the requestor + plant managers until it is filed. At most one send per ~day (lastReminderAt).
export async function labOrderReminderSweep(orgId: string): Promise<{ orgId: string; reminded: number }> {
  const now = Date.now()
  const cutoff = new Date(now - 2 * DAY_MS)
  const orders = await LabTestOrder.find({
    orgId, status: 'approved', approvedAt: { $lte: cutoff }, expenseId: { $exists: true },
  })
  let reminded = 0
  for (const order of orders) {
    const last = order.get('lastReminderAt') as Date | undefined
    if (last && now - new Date(last).getTime() < 20 * 3600 * 1000) continue   // already reminded today
    const exp = await Expense.findById(order.get('expenseId')).select('status').lean()
    if (isFiled(exp)) continue                                                // filed → nothing to chase
    const approvedAt = order.get('approvedAt') as Date
    const daysOverdue = Math.max(2, Math.floor((now - new Date(approvedAt).getTime()) / DAY_MS))
    const sent = await notifyLabOrderReminder(orgId, order.toObject() as any, daysOverdue)
    if (sent.length) {
      order.set('lastReminderAt', new Date())
      order.get('timeline').push({ event: 'reminder_sent', at: new Date(), note: `${daysOverdue}d overdue` })
      await order.save()
      reminded++
    }
  }
  return { orgId, reminded }
}

export async function labOrderReminderSweepAllOrgs(): Promise<{ orgId: string; reminded: number }[]> {
  const orgs = await LabTestOrder.distinct('orgId', { status: 'approved' })
  const out: { orgId: string; reminded: number }[] = []
  for (const orgId of orgs as string[]) out.push(await labOrderReminderSweep(orgId))
  return out
}
