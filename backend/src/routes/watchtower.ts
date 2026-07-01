// backend/src/routes/watchtower.ts
import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { buildWatchTower, sweepWatchTower, sweepAllOrgs } from '../services/watchtowerData'
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import TaskDurationConfig from '../models/TaskDurationConfig'
import { DEFAULT_DURATION_MODEL, TASK_UNIT_BASIS } from '../services/durations'

const router = Router()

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
  const basis: Record<string, string> = {}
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

// Per-job task timeline. Placed AFTER /config/durations so literal paths are not shadowed by the param route.
router.get('/:jobId', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  const job = await ProductionJob.findOne({ _id: req.params.jobId, orgId: res.locals.orgId }).select('poNumber')
  if (!job) { res.status(404).json({ error: 'not_found' }); return }
  const tasks = await Task.find({ jobId: req.params.jobId, orgId: res.locals.orgId })
    .select('taskType status assignedToName expectedMinutes dueDate readyAt startedAt completedAt durationMinutes sequence')
    .sort({ sequence: 1 })
  res.json({
    jobId: String(job._id), poNumber: job.get('poNumber') ?? null,
    tasks: tasks.map(t => ({
      taskType: t.get('taskType'), status: t.get('status'), owner: t.get('assignedToName') ?? null,
      expectedMinutes: t.get('expectedMinutes') ?? null, dueDate: t.get('dueDate') ?? null,
      readyAt: t.get('readyAt') ?? null, startedAt: t.get('startedAt') ?? null,
      completedAt: t.get('completedAt') ?? null, durationMinutes: t.get('durationMinutes') ?? null,
    })),
  })
})

export default router
