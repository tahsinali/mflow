import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import User from '../models/User'
import { computeWorkHistory } from '../services/workHistory'

const router = Router()
// Who can view other workers' history: the oversight roles.
const ACCESS_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const gate = (res: any) => ACCESS_ROLES.some((r) => hasRole(res, r))

// Selectable users for the combobox — everyone in the org (active first).
router.get('/users', requireAuth, async (_req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  const users = await User.find({ orgId: res.locals.orgId })
    .select('firebaseUid displayName roles isActive')
    .lean()
  const list = users
    .map((u: any) => ({
      uid: u.firebaseUid as string,
      displayName: (u.displayName as string) ?? u.email ?? u.firebaseUid,
      roles: (u.roles as string[]) ?? [],
      isActive: u.isActive !== false,
    }))
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.displayName.localeCompare(b.displayName))
  res.json({ users: list })
})

router.get('/', requireAuth, async (req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  const userId = String(req.query.userId ?? '').trim()
  if (!userId) return res.status(400).json({ error: 'userId_required' })
  const parseDate = (v: unknown): Date | null => {
    if (!v) return null
    const d = new Date(String(v))
    return isNaN(d.getTime()) ? null : d
  }
  try {
    const rows = await computeWorkHistory(res.locals.orgId, {
      userId,
      from: parseDate(req.query.from),
      to: parseDate(req.query.to),
      po: req.query.po ? String(req.query.po) : null,
      shortId: req.query.shortId ? String(req.query.shortId) : null,
      product: req.query.product ? String(req.query.product) : null,
    })
    res.json({ rows })
  } catch (err) {
    console.error('[work-history]', err)
    res.status(400).json({ error: 'work_history_failed' })
  }
})

export default router
