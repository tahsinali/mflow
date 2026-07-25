import { Router, Response } from 'express'
import mongoose from 'mongoose'
import LabTestOrder from '../models/LabTestOrder'
import { requireAuth, hasRole } from '../middleware/auth'
import { isSafePhotoUrl, MAX_PHOTOS } from '../services/photos'
import { notifyLabOrderEvent } from '../services/labOrderNotify'
import { spawnLabExpenseDraft, labOrderReminderSweep, labOrderReminderSweepAllOrgs, orgIsTest } from '../services/labOrders'

// Lab-test ORDERS — commissioning independent reports: itemized, costed, approved per item by a
// plant_manager, then handed to the expense flow. See the spec + models/LabTestOrder.ts.
const router = Router()

// Raise / edit-a-rework / cancel: quality_manager + managers. Approve per item: plant_manager only.
const RAISE_ROLES = ['plant_manager', 'ops_manager', 'quality_manager']
const canRaise = (res: Response) => RAISE_ROLES.some(r => hasRole(res, r))
const canApprove = (res: Response) => hasRole(res, 'plant_manager')

// ── input allowlists ────────────────────────────────────────────────────────────
function pickFiles(raw: any): { url: string; name: string }[] {
  if (!Array.isArray(raw)) return []
  const out: { url: string; name: string }[] = []
  const seen = new Set<string>()
  for (const f of raw) {
    const url = String(f?.url ?? '').trim()
    if (!isSafePhotoUrl(url) || seen.has(url)) continue
    seen.add(url)
    out.push({ url, name: String(f?.name ?? '').trim().slice(0, 200) })
    if (out.length >= MAX_PHOTOS) break
  }
  return out
}

function pickItems(raw: any): { products: string[]; description: string; cost: number; status: string }[] {
  if (!Array.isArray(raw)) return []
  const out: { products: string[]; description: string; cost: number; status: string }[] = []
  for (const r of raw) {
    const products = Array.isArray(r?.products)
      ? [...new Set(r.products.map((p: unknown) => String(p ?? '').trim()).filter(Boolean))] as string[]
      : []
    const description = typeof r?.description === 'string' ? r.description.trim().slice(0, 300) : ''
    const cost = Number(r?.cost)
    // A line needs SOMETHING identifying it (a product or a description) and a non-negative cost.
    if (!products.length && !description) continue
    out.push({ products, description, cost: Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 100) / 100 : 0, status: 'pending' })
    if (out.length >= 50) break
  }
  return out
}

function serialize(o: any) {
  return o    // ₹ here is seen only by the requestor (their own costs) and plant_manager approvers.
}

// ── raise ─────────────────────────────────────────────────────────────────────────
router.post('/', requireAuth, async (req, res) => {
  if (!canRaise(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const items = pickItems(req.body?.items)
    if (!items.length) return res.status(400).json({ error: 'items_required' })
    const now = new Date()
    const order = await LabTestOrder.create({
      orgId, status: 'open',
      requestedBy: res.locals.uid, requestedByName: res.locals.displayName || '', requestedAt: now,
      notes: typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 1000) : '',
      quotationFiles: pickFiles(req.body?.quotationFiles),
      items,
      timeline: [{ event: 'raised', by: res.locals.uid, byName: res.locals.displayName || '', at: now }],
      isTest: await orgIsTest(orgId),
      createdBy: res.locals.uid,
    })
    notifyLabOrderEvent(orgId, order.toObject() as any, 'raised').catch(() => {})
    res.status(201).json({ id: order._id })
  } catch (err) {
    console.error('[lab-order raise]', err)
    res.status(400).json({ error: 'lab_order_raise_failed' })
  }
})

// ── lists ───────────────────────────────────────────────────────────────────────
// Approver / manager register.
router.get('/', requireAuth, async (req, res) => {
  if (!canRaise(res) && !canApprove(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const q: any = { orgId: res.locals.orgId }
    const status = req.query.status
    if (typeof status === 'string' && status && status !== 'all') {
      q.status = status === 'open' ? 'open' : status
    }
    const rows = await LabTestOrder.find(q).sort({ requestedAt: -1 }).limit(300).lean()
    res.json({ orders: rows.map(serialize) })
  } catch (err) {
    console.error('[lab-order list]', err)
    res.status(400).json({ error: 'lab_order_list_failed' })
  }
})

// Requestor's own orders.
router.get('/mine', requireAuth, async (_req, res) => {
  try {
    const rows = await LabTestOrder.find({ orgId: res.locals.orgId, requestedBy: res.locals.uid })
      .sort({ requestedAt: -1 }).limit(100).lean()
    res.json({ orders: rows.map(serialize) })
  } catch (err) {
    console.error('[lab-order mine]', err)
    res.status(400).json({ error: 'lab_order_mine_failed' })
  }
})

// ── per-item review (plant_manager) ─────────────────────────────────────────────────
router.post('/:id/items/:itemId/review', requireAuth, async (req, res) => {
  if (!canApprove(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.itemId)) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const orgId = res.locals.orgId
    const decision = req.body?.decision
    if (!['approve', 'rework', 'reject'].includes(decision)) return res.status(400).json({ error: 'invalid_value' })
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : ''
    if ((decision === 'rework' || decision === 'reject') && !reason) return res.status(400).json({ error: 'reason_required' })
    const newStatus = decision === 'approve' ? 'approved' : decision === 'rework' ? 'rework' : 'rejected'
    const event = decision === 'approve' ? 'item_approved' : decision === 'rework' ? 'item_rework' : 'item_rejected'
    const now = new Date()

    // Atomic on the specific still-pending item — decides double-decide races in the DB.
    const updated = await LabTestOrder.findOneAndUpdate(
      { _id: req.params.id, orgId, status: 'open', items: { $elemMatch: { _id: req.params.itemId, status: 'pending' } } },
      {
        $set: {
          'items.$.status': newStatus, 'items.$.reviewReason': decision === 'approve' ? '' : reason,
          'items.$.decidedBy': res.locals.uid, 'items.$.decidedByName': res.locals.displayName || '', 'items.$.decidedAt': now,
        },
        $push: { timeline: { event, by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_reviewable' })

    if (decision === 'rework') {
      const item = (updated.get('items') as any[]).find(i => String(i._id) === req.params.itemId)
      notifyLabOrderEvent(orgId, updated.toObject() as any, 'rework', { reason, itemDescription: item?.description }).catch(() => {})
    }

    await maybeResolve(res, updated)
    res.json({ ok: true })
  } catch (err) {
    console.error('[lab-order review]', err)
    res.status(400).json({ error: 'lab_order_review_failed' })
  }
})

// Resolve the order once no item is pending/rework: ≥1 approved → 'approved' + spawn ONE expense draft
// + email; else → 'rejected' + email. The status flip is atomic (status:'open' guard) so the expense is
// spawned exactly once even under concurrent item decisions.
async function maybeResolve(res: Response, order: any) {
  const items = order.get('items') as any[]
  if (items.some(i => i.status === 'pending' || i.status === 'rework')) return
  const orgId = res.locals.orgId
  const approved = items.filter(i => i.status === 'approved')
  const total = Math.round(approved.reduce((s, i) => s + (Number(i.cost) || 0), 0) * 100) / 100
  const newStatus = approved.length ? 'approved' : 'rejected'
  const now = new Date()
  const resolved = await LabTestOrder.findOneAndUpdate(
    { _id: order._id, orgId, status: 'open' },
    {
      $set: { status: newStatus, ...(approved.length ? { approvedAt: now, approvedTotal: total } : {}) },
      $push: { timeline: { event: newStatus, by: res.locals.uid, byName: res.locals.displayName || '', at: now } },
    },
    { new: true },
  )
  if (!resolved) return   // another decision resolved it first

  if (!approved.length) {
    notifyLabOrderEvent(orgId, resolved.toObject() as any, 'rejected').catch(() => {})
    return
  }
  // Spawn the draft expense the requestor files, link it, then tell them to file it.
  const expenseId = await spawnLabExpenseDraft({
    orgId, order: resolved, approvedItems: approved, total,
    actorUid: res.locals.uid, actorName: res.locals.displayName || '', isTest: !!resolved.get('isTest'),
  })
  await LabTestOrder.updateOne(
    { _id: resolved._id, expenseId: { $exists: false } },
    { $set: { expenseId }, $push: { timeline: { event: 'expense_created', by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } } },
  )
  notifyLabOrderEvent(orgId, resolved.toObject() as any, 'approved').catch(() => {})
}

// ── requestor edits a reworked item → back to pending ─────────────────────────────────
router.patch('/:id/items/:itemId', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.itemId)) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const orgId = res.locals.orgId
    const [one] = pickItems([req.body])
    if (!one) return res.status(400).json({ error: 'invalid_value' })
    // Only the requestor (or a manager) may fix a reworked item, and only while it is in 'rework'.
    const ownerOr: any[] = [{ requestedBy: res.locals.uid }]
    if (canRaise(res)) ownerOr.push({})   // managers may fix on the requestor's behalf
    const now = new Date()
    const updated = await LabTestOrder.findOneAndUpdate(
      { _id: req.params.id, orgId, status: 'open', $or: ownerOr, items: { $elemMatch: { _id: req.params.itemId, status: 'rework' } } },
      {
        $set: {
          'items.$.products': one.products, 'items.$.description': one.description, 'items.$.cost': one.cost,
          'items.$.status': 'pending', 'items.$.reviewReason': '',
        },
        $push: { timeline: { event: 'item_resubmitted', by: res.locals.uid, byName: res.locals.displayName || '', at: now } },
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_editable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[lab-order item patch]', err)
    res.status(400).json({ error: 'lab_order_item_patch_failed' })
  }
})

// ── cancel (requestor or manager) ─────────────────────────────────────────────────
router.post('/:id/cancel', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const ownerOr: any[] = [{ requestedBy: res.locals.uid }]
    if (canRaise(res)) ownerOr.push({})
    const now = new Date()
    const updated = await LabTestOrder.findOneAndUpdate(
      { _id: req.params.id, orgId, status: 'open', $or: ownerOr },
      { $set: { status: 'cancelled' }, $push: { timeline: { event: 'cancelled', by: res.locals.uid, byName: res.locals.displayName || '', at: now } } },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_cancellable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[lab-order cancel]', err)
    res.status(400).json({ error: 'lab_order_cancel_failed' })
  }
})

// ── dunning sweep (cron + manual) ─────────────────────────────────────────────────
router.post('/reminder-sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await labOrderReminderSweepAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!canApprove(res)) return res.status(403).json({ error: 'forbidden' })
    res.json(await labOrderReminderSweep(res.locals.orgId))
  })
})

export default router
