// backend/src/routes/watchtower.ts
import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { buildWatchTower, sweepWatchTower, sweepAllOrgs } from '../services/watchtowerData'
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import TaskDurationConfig from '../models/TaskDurationConfig'
import { DEFAULT_DURATION_MODEL, TASK_UNIT_BASIS, UnitBasis } from '../services/durations'
import { computeRateReport } from '../services/rateReport'
import { computeProductivity } from '../services/productivityDb'

const router = Router()
const PRODUCTIVITY_MAX_SPAN_MS = 366 * 24 * 3600 * 1000

// Live watch-tower state. Plant + ops managers only.
router.get('/', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  res.json(await buildWatchTower(res.locals.orgId))
})

// Proactive sweep — two auth paths:
//   1. Cron path: Cloud Scheduler sends `x-cron-secret: <CRON_SECRET>` (OIDC tokens are
//      not Firebase user tokens, so requireAuth would reject them). When CRON_SECRET is set
//      in the backend env and the header matches, we sweep all orgs and return an aggregate.
//      CRON_SECRET must be set in the backend .env (see .env.example).
//   2. Manager path (unchanged): falls through to requireAuth + manager role gate +
//      per-org sweep. A missing/invalid Firebase token still 401s; a non-manager still 403s.
router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json(await sweepAllOrgs())
    return
  }
  // Not a cron request — require a valid Firebase user token + manager role.
  requireAuth(req, res, async () => {
    if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
      res.status(403).json({ error: 'forbidden' })
      return
    }
    res.json(await sweepWatchTower(res.locals.orgId))
  })
})

// Config: get expected durations (defaults + basis + org overrides). Managers only.
router.get('/config/durations', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const docs = await TaskDurationConfig.find({ orgId: res.locals.orgId }).select('taskType setupMinutes perUnitMinutes').lean()
  const overrides: Record<string, { setupMinutes: number; perUnitMinutes: number }> = {}
  for (const d of docs) overrides[d.taskType as string] = { setupMinutes: d.setupMinutes as number, perUnitMinutes: d.perUnitMinutes as number }
  const basis: Record<string, UnitBasis> = {}
  for (const tt of Object.keys(DEFAULT_DURATION_MODEL)) basis[tt] = TASK_UNIT_BASIS[tt] ?? 'none'
  res.json({ defaults: DEFAULT_DURATION_MODEL, basis, overrides })
})

// Config: upsert one task's setup+perUnit duration override. Managers only.
router.put('/config/durations', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const taskType = String(req.body.taskType ?? '')
  const setupMinutes = Number(req.body.setupMinutes)
  const perUnitMinutes = Number(req.body.perUnitMinutes)
  if (!taskType || !Number.isFinite(setupMinutes) || setupMinutes < 0 || !Number.isFinite(perUnitMinutes) || perUnitMinutes < 0) {
    res.status(400).json({ error: 'bad_input' }); return
  }
  await TaskDurationConfig.findOneAndUpdate(
    { orgId: res.locals.orgId, taskType },
    { $set: { setupMinutes, perUnitMinutes } },
    { upsert: true },
  )
  res.json({ ok: true })
})

// Observed task-rate report over date windows. Optional ?from=&to= (YYYY-MM-DD). Managers only.
router.get('/rates', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  const parseDay = (v: unknown): Date | null => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
    const d = new Date(v + 'T00:00:00.000Z')
    return isNaN(d.getTime()) ? null : d
  }
  const from = parseDay(req.query.from)
  const to = parseDay(req.query.to)
  const custom = from && to && from.getTime() <= to.getTime() ? { from, to } : null
  try {
    res.json(await computeRateReport(res.locals.orgId, { custom }))
  } catch (err) {
    console.error('[watchtower rates]', err)
    res.status(400).json({ error: 'rate_report_failed' })
  }
})

// Observed productivity over an arbitrary [from, to) instant window — ACTUAL logged output per hour
// from the event stream (never task target volume, never completion-gated). Managers only.
router.get('/productivity', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  const from = new Date(String(req.query.from ?? ''))
  const to = new Date(String(req.query.to ?? ''))
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from || (to.getTime() - from.getTime()) > PRODUCTIVITY_MAX_SPAN_MS) {
    res.status(400).json({ error: 'invalid_range' })
    return
  }
  try {
    res.json(await computeProductivity(res.locals.orgId, from, to))
  } catch (err) {
    console.error('[watchtower productivity]', err)
    res.status(400).json({ error: 'productivity_failed' })
  }
})

// Per-job task timeline. Placed AFTER /config/durations so literal paths are not shadowed by the param route.
router.get('/:jobId', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  const job = await ProductionJob.findOne({ _id: req.params.jobId, orgId: res.locals.orgId }).select('poNumber status createdAt deliveryDeadline')
  if (!job) { res.status(404).json({ error: 'not_found' }); return }
  const tasks = await Task.find({ jobId: req.params.jobId, orgId: res.locals.orgId })
    .select('taskType status assignedToName expectedMinutes dueDate readyAt startedAt completedAt durationMinutes sequence')
    .sort({ sequence: 1 })
  res.json({
    jobId: String(job._id), poNumber: job.get('poNumber') ?? null,
    status: job.get('status') ?? null,
    createdAt: job.get('createdAt') ?? null,
    deliveryDeadline: job.get('deliveryDeadline') ?? null,
    tasks: tasks.map(t => ({
      taskType: t.get('taskType'), status: t.get('status'), owner: t.get('assignedToName') ?? null,
      expectedMinutes: t.get('expectedMinutes') ?? null, dueDate: t.get('dueDate') ?? null,
      readyAt: t.get('readyAt') ?? null, startedAt: t.get('startedAt') ?? null,
      completedAt: t.get('completedAt') ?? null, durationMinutes: t.get('durationMinutes') ?? null,
    })),
  })
})

export default router
