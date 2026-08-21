import { Router } from 'express'
import Notification from '../models/Notification'
import { requireAuth } from '../middleware/auth'

// Personal upkeep notifications — one model backing the bell menu (all mine), the "you have
// upkeep tasks" banner (unseen only), and the nav badge (unseen count). See models/Notification.ts
// and services/upkeepNotify.ts for how rows get written.
const router = Router()
const LIST_LIMIT = 50

router.get('/', requireAuth, async (_req, res) => {
  try {
    const rows = await Notification.find({ orgId: res.locals.orgId, uid: res.locals.uid, status: { $ne: 'dismissed' } })
      .sort({ createdAt: -1 }).limit(LIST_LIMIT).lean()
    res.json({ notifications: rows })
  } catch (err) {
    console.error('[notifications get]', err)
    res.status(400).json({ error: 'notifications_failed' })
  }
})

router.get('/badge', requireAuth, async (_req, res) => {
  try {
    const unseen = await Notification.countDocuments({ orgId: res.locals.orgId, uid: res.locals.uid, status: 'unseen' })
    res.json({ unseen })
  } catch (err) {
    console.error('[notifications badge]', err)
    res.status(400).json({ error: 'notifications_badge_failed' })
  }
})

router.post('/:id/acknowledge', requireAuth, async (req, res) => {
  try {
    const n = await Notification.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, uid: res.locals.uid, status: 'unseen' },
      { $set: { status: 'acknowledged' } },
    )
    if (!n) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[notifications acknowledge]', err)
    res.status(400).json({ error: 'notifications_acknowledge_failed' })
  }
})

router.post('/:id/dismiss', requireAuth, async (req, res) => {
  try {
    const n = await Notification.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, uid: res.locals.uid, status: { $ne: 'dismissed' } },
      { $set: { status: 'dismissed' } },
    )
    if (!n) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[notifications dismiss]', err)
    res.status(400).json({ error: 'notifications_dismiss_failed' })
  }
})

export default router
