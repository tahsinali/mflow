import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { buildDemandDashboard, generateSummaries } from '../services/demandDashboard'

// Demand Dashboard: every sales order with a short LLM-written fulfilment narrative. Manager-facing
// (plant_manager / ops_manager). Units + kg only — this view carries no ₹, so no money gate is needed.
const router = Router()
const VIEW_ROLES = ['plant_manager', 'ops_manager']

// Which closed-order window the ?days= param maps to. Open orders are always shown; this only bounds how
// far back closed (delivered / short-closed) orders reach. 'all' removes the bound.
const WINDOWS: Record<string, number | null> = { '7': 7, '30': 30, '90': 90, '365': 365, all: null }

// The dashboard payload — facts + whatever narrative is already cached (no LLM calls, paints instantly) —
// plus a `scope` block so the page can state exactly what's shown (counts + the closed-order window).
router.get('/dashboard', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const daysParam = String(req.query.days ?? '90')
  const closedWithinDays = daysParam in WINDOWS ? WINDOWS[daysParam] : 90
  try {
    const rows = await buildDemandDashboard(res.locals.orgId, new Date(), { closedWithinDays })
    const open = rows.filter(r => r.status === 'review' || r.status === 'created').length
    res.json({ rows, scope: { total: rows.length, open, closed: rows.length - open, closedWithinDays } })
  } catch (e) {
    console.error('[demand dashboard] failed', e)
    res.status(500).json({ error: 'demand_dashboard_failed' })
  }
})

// (Re)generate narratives for the given SOs (typically the stale/missing ones the client just loaded),
// concurrency-limited server-side. Returns id → fresh text; the client patches them in.
router.post('/summarize', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const poIds = Array.isArray(req.body?.poIds) ? (req.body.poIds as any[]).map(String).slice(0, 60) : []
  const force = req.body?.force === true   // re-roll the prose even when the facts are unchanged
  if (!poIds.length) return res.json({ summaries: {} })
  try {
    const summaries = await generateSummaries(res.locals.orgId, poIds, new Date(), force)
    res.json({ summaries })
  } catch (e) {
    console.error('[demand summarize] failed', e)
    res.status(500).json({ error: 'demand_summarize_failed' })
  }
})

export default router
