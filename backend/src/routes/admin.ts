import { Router } from 'express'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import Organization from '../models/Organization'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth } from '../middleware/auth'
import { cleanupTaskTimers } from '../services/timerCleanup'

const router = Router()
const requirePlantManager = (res: any) => res.locals.role === 'plant_manager'

router.get('/test-data-stats', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const jobs = await ProductionJob.countDocuments({ orgId: res.locals.orgId, isTest: true })
  const jobIds = await ProductionJob.find({ orgId: res.locals.orgId, isTest: true }).distinct('_id')
  const tasks = await Task.countDocuments({ jobId: { $in: jobIds } })
  res.json({ jobs, tasks })
})

router.post('/go-live', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const org = await Organization.findOne({ slug: res.locals.orgId })
  const old = org?.settings?.mode ?? 'pilot'
  await Organization.findOneAndUpdate({ slug: res.locals.orgId },
    { $set: { 'settings.mode': 'live', 'settings.wentLiveAt': new Date(), 'settings.wentLiveBy': res.locals.uid } })
  await ConfigAuditLog.create({ orgId: res.locals.orgId, scope: 'system_mode', param: 'mode',
    oldValue: old, newValue: 'live', changedBy: res.locals.displayName || res.locals.uid })
  res.json({ ok: true })
})

router.post('/purge-test-data', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    // SAFETY: hard-filtered to isTest:true — real data can never be deleted here.
    const jobs = await ProductionJob.find({ orgId, isTest: true }).select('_id')
    const jobIds = jobs.map(j => j._id)
    const tasks = await Task.find({ jobId: { $in: jobIds } }).select('_id')
    const taskIds = tasks.map(t => String(t._id))

    // Do the actual purge (Mongo) FIRST and respond — this must not depend on RTDB.
    const taskRes = await Task.deleteMany({ orgId, jobId: { $in: jobIds } })
    const jobRes = await ProductionJob.deleteMany({ _id: { $in: jobIds }, isTest: true })
    res.json({ jobsDeleted: jobRes.deletedCount, tasksDeleted: taskRes.deletedCount })

    // Best-effort RTDB timer cleanup AFTER responding — time-bounded so a broken/slow RTDB
    // (e.g. expired ADC credentials) can never hang or fail the purge.
    void cleanupTaskTimers(orgId, taskIds)
  } catch (err) {
    console.error('[purge]', err)
    res.status(400).json({ error: 'purge_failed' })
  }
})

const DEFAULT_OFFSETS = { milling: 2, sieving: 2, packing: 1, dispatch: 0, inbound: 2 }

router.get('/scheduling-config', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const org = await Organization.findOne({ slug: res.locals.orgId })
  const s = org?.get('settings') as any
  res.json({
    leadTimeOffsetDays: s?.leadTimeOffsetDays ?? DEFAULT_OFFSETS,
    weeklyOffDays: s?.weeklyOffDays ?? [0],
    holidays: s?.holidays ?? [],
    stockHorizonDays: s?.stockHorizonDays ?? 3,
  })
})

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

router.patch('/scheduling-config', requireAuth, async (req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const body = req.body ?? {}
  const set: Record<string, unknown> = {}

  if (body.leadTimeOffsetDays) {
    const o = body.leadTimeOffsetDays
    for (const k of ['milling', 'sieving', 'packing', 'dispatch', 'inbound']) {
      const v = Number(o[k])
      if (!Number.isInteger(v) || v < 0 || v > 30) return res.status(400).json({ error: 'invalid_offset' })
    }
    set['settings.leadTimeOffsetDays'] = {
      milling: Number(o.milling), sieving: Number(o.sieving),
      packing: Number(o.packing), dispatch: Number(o.dispatch), inbound: Number(o.inbound),
    }
  }
  if (body.weeklyOffDays) {
    if (!Array.isArray(body.weeklyOffDays) ||
        !body.weeklyOffDays.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
      return res.status(400).json({ error: 'invalid_off_days' })
    }
    set['settings.weeklyOffDays'] = body.weeklyOffDays
  }
  if (body.holidays) {
    if (!Array.isArray(body.holidays) || !body.holidays.every((h: unknown) => typeof h === 'string' && ISO_DATE.test(h))) {
      return res.status(400).json({ error: 'invalid_holidays' })
    }
    set['settings.holidays'] = body.holidays
  }
  if (body.stockHorizonDays !== undefined) {
    const h = Number(body.stockHorizonDays)
    if (!Number.isInteger(h) || h < 1 || h > 30) return res.status(400).json({ error: 'invalid_horizon' })
    set['settings.stockHorizonDays'] = h
  }
  if (Object.keys(set).length === 0) return res.status(400).json({ error: 'nothing_to_update' })

  try {
    await Organization.findOneAndUpdate({ slug: res.locals.orgId }, { $set: set })
    await ConfigAuditLog.create({
      orgId: res.locals.orgId, scope: 'org_settings', param: 'scheduling_config',
      oldValue: '', newValue: JSON.stringify(set), changedBy: res.locals.displayName || res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[scheduling-config update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

export default router
