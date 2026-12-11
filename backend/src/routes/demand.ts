import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { buildDemandDashboard, generateSummaries } from '../services/demandDashboard'
import { startOfTodayIST, startOfMonthIST } from '../services/poExpiry'
import { shortNameMap } from '../services/clientShortNames'

// Demand Dashboard: every sales order with a short LLM-written fulfilment narrative. Manager-facing
// (plant_manager / ops_manager). Units + kg only — this view carries no ₹, so no money gate is needed.
const router = Router()
const VIEW_ROLES = ['plant_manager', 'ops_manager', 'quality_manager']

const DAY = 864e5
const RANGE_KEYS = ['today', 'yesterday', 'last7', 'last30', 'last90', 'mtd', 'custom'] as const
type RangeKey = (typeof RANGE_KEYS)[number]
const DEFAULT_RANGE: RangeKey = 'last7'
export const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
// A YYYY-MM-DD (an IST calendar day) → 00:00 IST of that day. Noon-UTC lands mid-IST-day so the day
// resolves regardless of the ±5:30 shift.
const istMidnightFromYmd = (ymd: string) => startOfTodayIST(new Date(`${ymd}T12:00:00Z`))
const isYmd = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)

// Resolve the requested preset (or custom from/to) into the [from, to) dispatch-target window that bounds
// CLOSED orders (open orders always show). `to` is exclusive — start of the day after the last one shown.
export function resolveRange(rangeParam: string, fromYmd: unknown, toYmd: unknown, now: Date): { range: RangeKey; from: Date; to: Date } {
  const sot = startOfTodayIST(now)
  const tomorrow = new Date(sot.getTime() + DAY)
  switch (rangeParam) {
    case 'today': return { range: 'today', from: sot, to: tomorrow }
    case 'yesterday': return { range: 'yesterday', from: new Date(sot.getTime() - DAY), to: sot }
    case 'mtd': return { range: 'mtd', from: startOfMonthIST(now), to: tomorrow }
    case 'last30': return { range: 'last30', from: new Date(sot.getTime() - 29 * DAY), to: tomorrow }
    case 'last90': return { range: 'last90', from: new Date(sot.getTime() - 89 * DAY), to: tomorrow }
    case 'custom':
      if (isYmd(fromYmd) && isYmd(toYmd)) {
        const from = istMidnightFromYmd(fromYmd)
        const to = new Date(istMidnightFromYmd(toYmd).getTime() + DAY) // inclusive of the 'to' day
        if (to > from) return { range: 'custom', from, to }
      }
      return resolveRange(DEFAULT_RANGE, null, null, now)   // malformed custom → sensible default
    case 'last7':
    default: return { range: 'last7', from: new Date(sot.getTime() - 6 * DAY), to: tomorrow }
  }
}

// The dashboard payload — facts + whatever narrative is already cached (no LLM calls, paints instantly) —
// plus a `scope` block so the page can state exactly what's shown (counts + the dispatch-target window).
router.get('/dashboard', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { range, from, to } = resolveRange(String(req.query.range ?? DEFAULT_RANGE), req.query.from, req.query.to, new Date())
  try {
    const [rows, shortNames] = await Promise.all([
      buildDemandDashboard(res.locals.orgId, new Date(), { closedFrom: from, closedTo: to }),
      shortNameMap(res.locals.orgId),
    ])
    const withShortNames = rows.map(r => ({ ...r, clientShortName: (r.clientGstin && shortNames.get(r.clientGstin)) ?? null }))
    const open = rows.filter(r => r.status === 'review' || r.status === 'created').length
    // from/to are the inclusive IST calendar days actually shown (to is exclusive internally).
    res.json({ rows: withShortNames, scope: { total: rows.length, open, closed: rows.length - open, range, from: istDay(from), to: istDay(new Date(to.getTime() - DAY)) } })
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
