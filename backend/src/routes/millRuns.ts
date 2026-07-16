import { Router } from 'express'
import mongoose from 'mongoose'
import MillRun from '../models/MillRun'
import Equipment from '../models/Equipment'
import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import SubLot from '../models/SubLot'
import Task from '../models/Task'
import Organization from '../models/Organization'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()

// A machine is "busy" if it has a mill-run in any non-done state, in any job.
const BUSY_STATES = ['pre_clean', 'setup', 'trial', 'running', 'cooling', 'stopped', 'post_clean'] as const
const FINENESS = ['normal', 'fine', 'coarse']
const COARSENESS = ['fine', 'medium_fine', 'medium', 'coarse']

// Guard against NoSQL operator injection: only accept well-formed ObjectId strings
// from client input before it reaches a query.
const isId = (v: unknown): v is string => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v)

async function ownJob(orgId: string, jobId: string) {
  return ProductionJob.findOne({ _id: jobId, orgId })
}

// Free stone mills for the pool picker
router.get('/equipment/available', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  const busy = await MillRun.find({ orgId, status: { $in: [...BUSY_STATES] } }).distinct('equipmentId')
  const mills = await Equipment.find({
    orgId, type: 'stone_mill', isActive: true, _id: { $nin: busy },
  }).sort({ machineNumber: 1 })
  res.json(mills)
})

// List a job's mill-runs
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId
  if (!isId(jobId)) return res.status(400).json({ error: 'missing_jobId' })
  const runs = await MillRun.find({ orgId: res.locals.orgId, jobId }).sort({ createdAt: 1 })
  res.json(runs)
})

// Sieve-run pool for a variety, across that variety's ACTIVE jobs (in production — completed/dispatched
// excluded so finished cycles don't inflate it). The siever works in FLOUR, so the ceiling must be in
// flour: `flourMilledKg` = grain loaded × extraction yield (grain ≠ flour — ~8% is lost in milling),
// and `flourMilledKg − sievedKg` = flour milled but not yet sieved = how much more the siever can log.
// `milledKg` (raw grain) is kept for reference. One sieve run per variety at a time (per ops), so the
// variety scope is unambiguous — no per-run attribution needed.
const DEFAULT_YIELD = 0.92
router.get('/pool', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const variety = String(req.query.variety ?? '').trim()
  const empty = { milledKg: 0, flourMilledKg: 0, sievedKg: 0, yieldPct: DEFAULT_YIELD }
  if (!variety) return res.json(empty)
  // The current milling/sieving BATCH = variety jobs whose Sieve Run isn't done yet. Excludes finished
  // cycles (already sieved, now in packing) whose grain would otherwise inflate the ceiling.
  const activeJobs = await ProductionJob.find({ orgId, grainVariety: variety, status: { $in: ['pending', 'in_progress'] } })
    .select('_id').lean()
  const activeIds = activeJobs.map(j => j._id)
  if (!activeIds.length) return res.json(empty)
  const doneSieve = new Set(
    (await Task.find({ orgId, jobId: { $in: activeIds }, taskType: 'siever_sieve_run', status: 'done' }).select('jobId').lean())
      .map(t => String(t.jobId)),
  )
  const jobIds = activeIds.filter(id => !doneSieve.has(String(id)))
  if (!jobIds.length) return res.json(empty)
  const runs = await MillRun.find({ orgId, jobId: { $in: jobIds } }).select('hopperLoads').lean()
  const milledKg = runs.reduce(
    (s, r) => s + ((r.hopperLoads as Array<{ kg?: number }> | undefined) ?? []).reduce((a, l) => a + (Number(l.kg) || 0), 0),
    0,
  )
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('yieldPct').lean()
  const yieldPct = Number((cfg as any)?.yieldPct) || DEFAULT_YIELD
  const flourMilledKg = milledKg * yieldPct
  const lots = await SubLot.find({ orgId, jobId: { $in: jobIds } }).select('kg').lean()
  const sievedKg = lots.reduce((s, l) => s + (Number(l.kg) || 0), 0)
  res.json({ milledKg, flourMilledKg, sievedKg, yieldPct })
})

// Pull a machine into a job (miller only)
router.post('/', requireAuth, async (req, res) => {
  if (!hasRole(res, 'miller')) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId as string
    if (!isId(req.body?.jobId)) return res.status(400).json({ error: 'invalid_jobId' })
    if (!isId(req.body?.equipmentId)) return res.status(400).json({ error: 'invalid_equipmentId' })
    const job = await ownJob(orgId, req.body.jobId)
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const equipment = await Equipment.findOne({ _id: req.body.equipmentId, orgId, type: 'stone_mill', isActive: true })
    if (!equipment) return res.status(404).json({ error: 'equipment_not_found' })
    // NOTE: busy-check + create is a TOCTOU window (two near-simultaneous pulls of the
    // same machine could both pass). Accepted for the pilot — the UI hides busy mills and
    // there is a single miller. Harden later via a transaction or a status-scoped unique guard.
    const busy = await MillRun.findOne({ orgId, equipmentId: equipment._id, status: { $in: [...BUSY_STATES] } })
    if (busy) return res.status(409).json({ error: 'equipment_busy' })
    const run = await MillRun.create({
      orgId, jobId: job._id, equipmentId: equipment._id,
      millNumber: equipment.get('machineNumber') ?? undefined, status: 'pre_clean', createdBy: res.locals.uid,
    })
    res.json(run)
  } catch (err) {
    console.error('[millrun create]', err)
    res.status(400).json({ error: 'millrun_create_failed' })
  }
})

// Allowed status transitions (current -> next)
const TRANSITIONS: Record<string, string[]> = {
  pre_clean: ['setup'],
  setup: ['trial'],
  trial: ['running'],
  running: ['cooling', 'stopped'],
  cooling: ['running', 'stopped'],
  stopped: ['post_clean'],
  post_clean: ['done'],
}

// Org milling config (temp threshold + floor check interval). DECLARED BEFORE '/:id' — otherwise
// a PATCH to '/config' is captured by the '/:id' (miller-gated) lifecycle route and a plant_manager
// gets a 403. (GET '/config' was unaffected only because there's no GET '/:id'.)
router.get('/config', requireAuth, async (_req, res) => {
  const org = await Organization.findOne({ slug: res.locals.orgId })
  res.json({
    millTempMaxC: (org?.get('settings')?.millTempMaxC as number) ?? 50,
    millCheckIntervalMinutes: (org?.get('settings')?.millCheckIntervalMinutes as number) ?? 45,
  })
})

// Update org milling config (plant_manager only). Currently: millCheckIntervalMinutes.
router.patch('/config', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const minutes = Number(req.body?.millCheckIntervalMinutes)
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 480) return res.status(400).json({ error: 'invalid_value' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId })
    const old = (org?.get('settings')?.millCheckIntervalMinutes as number) ?? 45
    await Organization.findOneAndUpdate(
      { slug: res.locals.orgId },
      { $set: { 'settings.millCheckIntervalMinutes': minutes } },
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId, scope: 'org_settings', param: 'millCheckIntervalMinutes',
      oldValue: old, newValue: minutes, changedBy: res.locals.displayName || res.locals.uid,
    })
    res.json({ ok: true, millCheckIntervalMinutes: minutes })
  } catch (err) {
    console.error('[millrun config update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

// Advance a mill-run's lifecycle (miller only). Body: { to, data }
router.patch('/:id', requireAuth, async (req, res) => {
  if (!hasRole(res, 'miller')) return res.status(403).json({ error: 'forbidden' })
  const to = String(req.body?.to ?? '')
  const data = (req.body?.data ?? {}) as Record<string, unknown>
  try {
    const run = await MillRun.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!run) return res.status(404).json({ error: 'not_found' })
    const from = run.get('status') as string
    if (!TRANSITIONS[from]?.includes(to)) return res.status(409).json({ error: 'bad_transition' })

    const set: Record<string, unknown> = { status: to }
    if (to === 'setup') set.preClean = { items: data.items ?? [], grainVerified: !!data.grainVerified, at: new Date() }
    if (to === 'trial') {
      const coarseness = String(data.coarseness)
      if (!COARSENESS.includes(coarseness)) return res.status(400).json({ error: 'invalid_value' })
      set.setup = { coarseness, rpm: Number(data.rpm), at: new Date() }
    }
    if (to === 'running' && from === 'trial') set.trial = { at: new Date() }
    if (to === 'done') set.postClean = {
      cleaned: data.cleaned !== false,
      items: Array.isArray(data.items) ? data.items : [],
      note: typeof data.note === 'string' ? data.note : '',
      at: new Date(),
    }

    const filter = { _id: run._id, orgId: res.locals.orgId, status: from }
    const updated = await MillRun.findOneAndUpdate(
      filter as any,
      { $set: set }, { new: true }
    )
    if (!updated) return res.status(409).json({ error: 'state_changed' })
    res.json(updated)
  } catch (err) {
    console.error('[millrun update]', err)
    res.status(400).json({ error: 'millrun_update_failed' })
  }
})

// Append a hopper load (miller only, running only). The miller enters kg directly now.
router.post('/:id/loads', requireAuth, async (req, res) => {
  if (!hasRole(res, 'miller')) return res.status(403).json({ error: 'forbidden' })
  const kg = Number(req.body?.kg)
  if (!Number.isFinite(kg) || kg <= 0) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const filter = { _id: req.params.id, orgId: res.locals.orgId, status: 'running' }
    const updated = await MillRun.findOneAndUpdate(
      filter as any,
      { $push: { hopperLoads: { kg, at: new Date() } } },
      { new: true }
    )
    if (!updated) return res.status(409).json({ error: 'not_running' })
    res.json(updated)
  } catch (err) {
    console.error('[millrun load]', err)
    res.status(400).json({ error: 'millrun_load_failed' })
  }
})

// Append an in-run check (miller only, running/cooling)
router.post('/:id/checks', requireAuth, async (req, res) => {
  if (!hasRole(res, 'miller')) return res.status(403).json({ error: 'forbidden' })
  const temperature = Number(req.body?.temperature)
  const fineness = String(req.body?.fineness)
  const action = req.body?.action == null ? null : String(req.body.action)
  if (!Number.isFinite(temperature) || !FINENESS.includes(fineness)) return res.status(400).json({ error: 'invalid_value' })
  if (action !== null && !['corrected', 'cooled'].includes(action)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const filter = { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['running', 'cooling'] } }
    const updated = await MillRun.findOneAndUpdate(
      filter as any,
      { $push: { inRunChecks: {
        temperature, fineness, action,
        remedied: action === 'corrected',
        notes: typeof req.body?.notes === 'string' ? req.body.notes : '', at: new Date(),
      } } },
      { new: true }
    )
    if (!updated) return res.status(409).json({ error: 'not_active' })
    res.json(updated)
  } catch (err) {
    console.error('[millrun check]', err)
    res.status(400).json({ error: 'millrun_check_failed' })
  }
})

// Remove a mis-added machine (miller only) — allowed until it's acted upon, i.e. while
// still in pre_clean or setup (before trial), so accidental adds can be undone.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!hasRole(res, 'miller')) return res.status(403).json({ error: 'forbidden' })
  try {
    const filter: Record<string, unknown> = {
      _id: req.params.id,
      orgId: res.locals.orgId,
      status: { $in: ['pre_clean', 'setup'] },
      'hopperLoads.0': { $exists: false },
    }
    const deleted = await MillRun.findOneAndDelete(filter as any)
    if (!deleted) return res.status(409).json({ error: 'not_removable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[millrun delete]', err)
    res.status(400).json({ error: 'millrun_delete_failed' })
  }
})

// Floor-wide 45-min check result: { allOk: true } or { incidents: [{ millNumber, issue, action, note }] }
router.post('/check', requireAuth, async (req, res) => {
  if (!hasRole(res, 'miller')) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const body = req.body as { allOk?: boolean; incidents?: Array<{ millNumber: number; issue: 'temperature' | 'coarseness'; action: string; note?: string }> }
  const running = await MillRun.find({ orgId, status: { $in: ['running', 'cooling'] } })
  const now = new Date()
  for (const inc of body.incidents ?? []) {
    if (!inc || !Number.isFinite(inc.millNumber)) continue
    if (inc.issue !== 'temperature' && inc.issue !== 'coarseness') continue
    if (!['cooled', 'corrected', 'stopped', 'continue'].includes(inc.action)) continue
    const run = running.find(r => (r.get('millNumber') as number) === inc.millNumber)
    if (!run) continue
    ;(run.get('inRunChecks') as any[]).push({
      at: now,
      temperature: 0,
      fineness: inc.issue === 'coarseness' ? 'coarse' : 'normal',
      remedied: inc.action !== 'continue',
      action: inc.action === 'corrected' ? 'corrected' : inc.action === 'cooled' ? 'cooled' : null,
      notes: `${inc.issue}${inc.note ? ': ' + inc.note : ''}`,
    })
    await run.save()
  }
  res.json({ ok: true, checkedMills: running.map(r => (r.get('millNumber') as number)) })
})

export default router
