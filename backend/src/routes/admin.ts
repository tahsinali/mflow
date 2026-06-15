import { Router } from 'express'
import { getDatabase } from 'firebase-admin/database'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import Organization from '../models/Organization'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth } from '../middleware/auth'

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
    // SAFETY: hard-filtered to isTest:true — real data can never be deleted here.
    const jobs = await ProductionJob.find({ orgId: res.locals.orgId, isTest: true }).select('_id')
    const jobIds = jobs.map(j => j._id)
    const tasks = await Task.find({ jobId: { $in: jobIds } }).select('_id')
    // Best-effort RTDB timer cleanup
    try {
      const db = getDatabase()
      await Promise.all(tasks.map(t => db.ref(`timers/${res.locals.orgId}/${t._id}`).remove()))
    } catch (e) { console.error('[purge] RTDB cleanup failed (non-fatal)', e) }
    const taskRes = await Task.deleteMany({ orgId: res.locals.orgId, jobId: { $in: jobIds } })
    const jobRes = await ProductionJob.deleteMany({ _id: { $in: jobIds }, isTest: true })
    res.json({ jobsDeleted: jobRes.deletedCount, tasksDeleted: taskRes.deletedCount })
  } catch (err) {
    console.error('[purge]', err)
    res.status(400).json({ error: 'purge_failed' })
  }
})

export default router
