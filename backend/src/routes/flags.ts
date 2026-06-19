import { Router } from 'express'
import SystemFlag from '../models/SystemFlag'
import { requireAuth } from '../middleware/auth'
import { flagVisibleToRole } from '../services/flags'

const router = Router()

// Open flags for this org, filtered to what the caller's role should see (managers see all).
router.get('/', requireAuth, async (_req, res) => {
  try {
    const flags = await SystemFlag.find({ orgId: res.locals.orgId, status: 'open' }).sort({ createdAt: -1 })
    const roles = res.locals.roles as string[]
    const visible = flags.filter(f => roles.some(r => flagVisibleToRole((f.get('audience') as string[]) ?? [], r)))
    res.json(visible)
  } catch (err) {
    console.error('[flags get]', err)
    res.status(400).json({ error: 'flags_failed' })
  }
})

// Acknowledge an open flag (someone is on it). open -> acknowledged.
router.post('/:id/acknowledge', requireAuth, async (req, res) => {
  try {
    const flag = await SystemFlag.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'open' },
      { $set: { status: 'acknowledged', acknowledgedBy: res.locals.uid, acknowledgedAt: new Date() } },
    )
    if (!flag) return res.status(404).json({ error: 'flag_not_open' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[flags acknowledge]', err)
    res.status(400).json({ error: 'flag_acknowledge_failed' })
  }
})

// Resolve a flag (the underlying condition is handled). open|acknowledged -> resolved.
router.post('/:id/resolve', requireAuth, async (req, res) => {
  try {
    const flag = await SystemFlag.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['open', 'acknowledged'] } },
      { $set: { status: 'resolved', resolvedBy: res.locals.uid, resolvedAt: new Date() } },
    )
    if (!flag) return res.status(404).json({ error: 'flag_not_resolvable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[flags resolve]', err)
    res.status(400).json({ error: 'flag_resolve_failed' })
  }
})

export default router
