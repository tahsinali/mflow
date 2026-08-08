import { Router } from 'express'
import SystemFlag from '../models/SystemFlag'
import { requireAuth } from '../middleware/auth'
import { flagVisibleToRole, emitFlag } from '../services/flags'
import { computeCoverageFlags } from '../services/coverageFlags'

const router = Router()

// Floor help request: any worker can raise a free-text "need help" message that lands on the Live
// Alarms board for managers + supervisors. Routed through emitFlag (not a raw SystemFlag.create) so
// the critical-alert email bridge fires — a help request emails supervisors + managers immediately.
// Identity comes from the token, never the body.
router.post('/help', requireAuth, async (req, res) => {
  try {
    const text = String(req.body?.message ?? '').trim()
    if (!text || text.length > 500) return res.status(400).json({ error: 'invalid_message' })
    const who = (res.locals.displayName as string) || 'A worker'
    const context = typeof req.body?.context === 'string' ? req.body.context.slice(0, 80) : ''
    const payload: Record<string, unknown> = {}
    if (typeof req.body?.jobId === 'string') payload.jobId = req.body.jobId
    if (typeof req.body?.category === 'string') payload.category = req.body.category
    if (context) payload.context = context
    await emitFlag({
      orgId: res.locals.orgId,
      type: 'help_request',
      // Critical for now (re-evaluate in a few weeks) — every floor help request should command attention.
      severity: 'critical',
      audience: ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager'],
      message: context ? `${who} — ${context}: ${text}` : `${who}: ${text}`,
      source: 'floor_help',
      payload,
      createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[flags help]', err)
    res.status(400).json({ error: 'help_failed' })
  }
})

// Cap on how many alarms the board renders at once. The Andon board is meant to show what needs a
// human NOW; an unbounded list becomes noise. We keep every open flag in the DB (nothing is dropped),
// but only return the top slice — critical-first so a cap never buries a critical under info noise.
const FLAGS_LIMIT = 50
const SEV_RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 }

// Open flags for this org, filtered to what the caller's role should see (managers see all). Ordered
// critical → warning → info, then newest-first within a severity, and capped to FLAGS_LIMIT. `total`
// is the full visible count so the board can say "showing 50 of N".
router.get('/', requireAuth, async (_req, res) => {
  try {
    const roles = res.locals.roles as string[]
    const flags = await SystemFlag.find({ orgId: res.locals.orgId, status: 'open' })
    // Persisted flags → plain wire objects, so live-derived coverage flags can sit in the same list.
    const persisted = flags
      .filter(f => roles.some(r => flagVisibleToRole((f.get('audience') as string[]) ?? [], r)))
      .map(f => ({
        _id: String(f.get('_id')), type: f.get('type'), severity: f.get('severity'), audience: f.get('audience') ?? [],
        message: f.get('message'), source: f.get('source'), payload: f.get('payload') ?? {},
        status: f.get('status'), createdAt: f.get('createdAt'),
      }))
    // Live coverage shortfalls (auto-clearing, read-only). Never let them break the board if they throw.
    let derived: Awaited<ReturnType<typeof computeCoverageFlags>> = []
    try {
      const all = await computeCoverageFlags(res.locals.orgId, new Date())
      derived = all.filter(f => roles.some(r => flagVisibleToRole(f.audience, r)))
    } catch (e) {
      console.error('[flags coverage]', e)
    }
    const visible = [...derived, ...persisted]
    visible.sort((a, b) => {
      const sev = (SEV_RANK[a.severity as string] ?? 3) - (SEV_RANK[b.severity as string] ?? 3)
      if (sev !== 0) return sev
      return new Date(b.createdAt as string).getTime() - new Date(a.createdAt as string).getTime()
    })
    res.json({ flags: visible.slice(0, FLAGS_LIMIT), total: visible.length, limit: FLAGS_LIMIT })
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
