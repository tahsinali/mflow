import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { ProductionPlan } from '../models/ProductionPlan'
import SubLot from '../models/SubLot'
import ProductConfig from '../models/ProductConfig'
import { istDayKey } from '../services/coverageDigest'
import { computeMillingPlan } from '../services/millingDemand'
import { millingSnapshotSweep, millingSnapshotSweepAllOrgs } from '../services/millingSnapshot'
import { buildHistoryReport, DEFAULT_PLAN_RANGE } from '../services/planHistory'
import { computeYieldReport } from '../services/millingYield'

// Plan-driven milling (Task 4): the manager's daily [variety, target kg] intent, with per-variety
// progress derived LIVE from SubLot (never stored — always recomputed from the current pool so a
// correction/reversal is reflected immediately, no separate reconciliation step).

const router = Router()
const PLANNER_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
// Read access is wider than write access: production roles (siever, Task 7's per-grain-lot card)
// need to read today's plan to pick a variety, but only PLANNER_ROLES may set targets. The plan
// payload (varieties + target/produced kg) carries no ₹ data, so this widening is safe.
const PLAN_READ_ROLES = [...PLANNER_ROLES, 'siever']
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

type Line = { variety: string; targetKg: number }
type Progress = Record<string, { producedKg: number; toGoKg: number }>

// producedKg = Σ non-reversed SubLot.kg for {orgId, variety, plannedForDay: day}. Queried directly
// against SubLot (not computeStock — that's org-wide on-hand, not scoped to a single plan day).
async function progressForLines(orgId: string, day: string, lines: Line[]): Promise<Progress> {
  const lots = await SubLot.find({ orgId, plannedForDay: day, reversedAt: { $exists: false } }).select('variety kg').lean()
  const byVariety: Record<string, number> = {}
  for (const l of lots) {
    if (!l.variety) continue
    byVariety[l.variety] = (byVariety[l.variety] ?? 0) + (l.kg ?? 0)
  }
  const progress: Progress = {}
  for (const line of lines) {
    const producedKg = byVariety[line.variety] ?? 0
    progress[line.variety] = { producedKg, toGoKg: Math.max(0, line.targetKg - producedKg) }
  }
  return progress
}

router.get('/', requireAuth, async (req, res) => {
  if (!PLAN_READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const day = String(req.query.day || istDayKey(new Date()))
    if (!DAY_RE.test(day)) return res.status(400).json({ error: 'bad_day' })

    const [plan, configs] = await Promise.all([
      ProductionPlan.findOne({ orgId, day }).lean(),
      // productType defaults to 'milled' in the schema, but that default is NOT backfilled onto
      // legacy configs created before the field existed — so an exact {productType:'milled'} filter
      // silently drops them from the dropdown (they render fine on the config page, which hydrates
      // the default). Treat anything that isn't an explicit blend as milled ($ne matches missing).
      ProductConfig.find({ orgId, productType: { $ne: 'blend' } }).select('productKey').lean(),
    ])
    const lines: Line[] = plan?.lines ?? []
    const progress = await progressForLines(orgId, day, lines)
    const varieties = configs.map(c => ({ key: c.productKey as string, name: c.productKey as string }))
    res.json({ day, lines, progress, varieties })
  } catch (err) {
    console.error('[plan get]', err)
    res.status(400).json({ error: 'plan_read_failed' })
  }
})

// Demand-driven proposals for the Milling Planner: per-variety campaigns (kg to mill within the
// horizon, netted against the pool), urgency, at-risk orders, and the production trend. Heavier than
// GET / (scans open POs + computeStock), so it's planner-only and always "today" (live board).
router.get('/demand', requireAuth, async (req, res) => {
  if (!PLANNER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const hRaw = Number(req.query.horizon)
    const horizon = Number.isFinite(hRaw) && hRaw > 0 ? Math.min(60, Math.round(hRaw)) : undefined
    const plan = await computeMillingPlan(res.locals.orgId, new Date(), horizon)
    res.json(plan)
  } catch (err) {
    console.error('[plan demand]', err)
    res.status(400).json({ error: 'plan_demand_failed' })
  }
})

router.put('/', requireAuth, async (req, res) => {
  if (!PLANNER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const uid = res.locals.uid
    const day = String(req.body.day ?? '')
    if (!DAY_RE.test(day)) return res.status(400).json({ error: 'bad_day' })

    // Explicit field allowlist — no `...req.body` spread. Drop lines with no variety or a
    // non-finite/negative target rather than persisting garbage.
    const rawLines = Array.isArray(req.body.lines) ? req.body.lines : []
    const lines: Line[] = rawLines
      .map((l: any) => ({ variety: String(l?.variety ?? ''), targetKg: Number(l?.targetKg) }))
      .filter((l: Line) => l.variety && Number.isFinite(l.targetKg) && l.targetKg >= 0)

    await ProductionPlan.findOneAndUpdate(
      { orgId, day },
      { $set: { lines, updatedBy: uid }, $setOnInsert: { orgId, day, createdBy: uid } },
      { upsert: true, new: true },
    )

    const progress = await progressForLines(orgId, day, lines)
    res.json({ day, lines, progress })
  } catch (err) {
    console.error('[plan put]', err)
    res.status(400).json({ error: 'plan_save_failed' })
  }
})

// History tab: date-filtered plan-vs-actual. Same read gate as /plan/demand (PLANNER_ROLES) — siever
// keeps live-Plan-only access, no history/yield (see plan doc's role decision).
router.get('/history', requireAuth, async (req, res) => {
  if (!PLANNER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await buildHistoryReport(
      res.locals.orgId, String(req.query.range ?? DEFAULT_PLAN_RANGE), req.query.from, req.query.to, new Date(),
    )
    res.json(report)
  } catch (err) {
    console.error('[plan history]', err)
    res.status(400).json({ error: 'plan_history_failed' })
  }
})

// Yield tab: grain-level + aggregate byproduct/extraction-yield over a date range. Default 'last7' —
// a single day is too noisy for a yield% trend read (see plan doc).
router.get('/yield', requireAuth, async (req, res) => {
  if (!PLANNER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computeYieldReport(
      res.locals.orgId, String(req.query.range ?? 'last7'), req.query.from, req.query.to, new Date(),
    )
    res.json(report)
  } catch (err) {
    console.error('[plan yield]', err)
    res.status(400).json({ error: 'plan_yield_failed' })
  }
})

// ── EOD snapshot + variance sweep (cron + manual) ────────────────────────────────
// Mirrors /compliance/sweep: a cron secret runs every org (fired by Cloud Scheduler ~23:55 IST); a
// manager can run it for their own org on demand (e.g. to backfill today's snapshot before a
// mid-evening History check).
router.post('/eod-sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    const result = await millingSnapshotSweepAllOrgs()
    res.json(result)
    return
  }
  requireAuth(req, res, async () => {
    if (!PLANNER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
    try {
      res.json(await millingSnapshotSweep(res.locals.orgId))
    } catch (err) {
      console.error('[plan eod-sweep]', err)
      res.status(400).json({ error: 'eod_sweep_failed' })
    }
  })
})

export default router
