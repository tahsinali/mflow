import { Router } from 'express'
import mongoose from 'mongoose'
import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import Equipment from '../models/Equipment'
import Vendor from '../models/Vendor'
import User from '../models/User'
import { requireAuth, hasRole } from '../middleware/auth'
import { emitFlag } from '../services/flags'
import {
  advanceDue, istStartOfToday, isPlantManager, stripCost, pickDetails, pickPhotos,
  COMPLIANCE_TYPES, FREQUENCIES, type ComplianceType,
} from '../services/compliance'
import { complianceOverdueSweep, complianceOverdueSweepAllOrgs } from '../services/complianceSweep'

// Facility-compliance logs (Maintenance & Repair, Hygiene, Pest Control). One engine, three log
// types. Personal "My Compliance" is open to every authenticated user (they only ever see items
// assigned to them); the full registers + schedule setup are managerial. ₹ costs are plant_manager-
// only and stripped server-side for everyone else.
const router = Router()

// Managers + supervisor + quality manager: view registers, verify, and configure schedules.
const MGR = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const canManage = (res: any) => MGR.some(r => hasRole(res, r))
const isType = (t: any): t is ComplianceType => COMPLIANCE_TYPES.includes(t)

// ── serialisation ───────────────────────────────────────────────────────────────
function serializeLog(doc: any, canMoney: boolean) {
  return { ...doc, details: stripCost(doc.details, canMoney) }
}

// ── personal view: my due / overdue / upcoming ───────────────────────────────────
// Open to ALL authenticated roles — a worker sees only the schedules assigned to them.
router.get('/mine', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const start = istStartOfToday()
    const endOfToday = new Date(start.getTime() + 24 * 3600 * 1000)
    const items = await ComplianceSchedule.find({ orgId, assignedTo: res.locals.uid, active: true })
      .sort({ nextDueAt: 1 }).lean()
    const overdue: any[] = [], today: any[] = [], upcoming: any[] = []
    for (const s of items as any[]) {
      const due = new Date(s.nextDueAt)
      if (due < start) overdue.push(s)
      else if (due < endOfToday) today.push(s)
      else upcoming.push(s)
    }
    res.json({ overdue, today, upcoming: upcoming.slice(0, 20) })
  } catch (err) {
    console.error('[compliance mine]', err)
    res.status(400).json({ error: 'compliance_mine_failed' })
  }
})

// Assignee picker for the schedule setup screen. Managerial, and returns the Firebase uid (what
// `assignedTo` stores + what "My Compliance" matches on) — not the Mongo _id.
router.get('/assignees', requireAuth, async (_req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const users = await User.find({ orgId: res.locals.orgId, isActive: { $ne: false } })
      .select('firebaseUid displayName roles').sort({ displayName: 1 }).lean()
    res.json({
      assignees: users
        .filter((u: any) => u.firebaseUid)
        .map((u: any) => ({ uid: u.firebaseUid, displayName: u.displayName, roles: u.roles ?? [] })),
    })
  } catch (err) {
    console.error('[compliance assignees]', err)
    res.status(400).json({ error: 'compliance_assignees_failed' })
  }
})

// Equipment picker (maintenance schedules) + vendor picker (pest / repairs). Managerial.
router.get('/equipment', requireAuth, async (_req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const rows = await Equipment.find({ orgId: res.locals.orgId, isActive: { $ne: false } })
      .select('name type machineNumber').sort({ name: 1 }).lean()
    res.json({ equipment: rows })
  } catch (err) {
    console.error('[compliance equipment]', err)
    res.status(400).json({ error: 'compliance_equipment_failed' })
  }
})

// ── schedules ─────────────────────────────────────────────────────────────────────
router.get('/schedules', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const q: any = { orgId, active: true }
    if (isType(req.query.type)) q.type = req.query.type
    const rows = await ComplianceSchedule.find(q).sort({ type: 1, nextDueAt: 1 }).lean()
    res.json({ schedules: rows })
  } catch (err) {
    console.error('[compliance schedules list]', err)
    res.status(400).json({ error: 'compliance_schedules_failed' })
  }
})

// Allowlist schedule config fields — never spread req.body.
async function pickSchedule(orgId: string, b: any) {
  const out: Record<string, unknown> = {}
  if (isType(b.type)) out.type = b.type
  if (typeof b.title === 'string' && b.title.trim()) out.title = b.title.trim().slice(0, 160)
  if (typeof b.target === 'string') out.target = b.target.trim().slice(0, 160)
  if (FREQUENCIES.includes(b.frequency)) out.frequency = b.frequency
  const iv = Number(b.intervalDays)
  if (b.intervalDays != null && Number.isFinite(iv) && iv > 0) out.intervalDays = iv
  out.requiresVerify = !!b.requiresVerify
  if (typeof b.assignedTo === 'string') out.assignedTo = b.assignedTo
  if (typeof b.assignedToName === 'string') out.assignedToName = b.assignedToName.trim().slice(0, 120)
  if (b.equipmentId && mongoose.isValidObjectId(b.equipmentId)) {
    const eq = await Equipment.findOne({ _id: b.equipmentId, orgId }).select('_id').lean()
    if (eq) out.equipmentId = b.equipmentId
  }
  if (b.vendorId && mongoose.isValidObjectId(b.vendorId)) {
    const v = await Vendor.findOne({ _id: b.vendorId, orgId }).select('_id').lean()
    if (v) out.vendorId = b.vendorId
  }
  return out
}

router.post('/schedules', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const cfg: any = await pickSchedule(orgId, req.body)
    if (!cfg.type || !cfg.title || !cfg.frequency) return res.status(400).json({ error: 'invalid_value' })
    // First due date: caller-supplied, else start of today.
    const firstDue = req.body?.nextDueAt ? new Date(req.body.nextDueAt) : istStartOfToday()
    if (isNaN(firstDue.getTime())) return res.status(400).json({ error: 'invalid_value' })
    const doc = await ComplianceSchedule.create({ orgId, createdBy: res.locals.uid, nextDueAt: firstDue, ...cfg })
    res.json({ id: doc._id })
  } catch (err) {
    console.error('[compliance schedule create]', err)
    res.status(400).json({ error: 'compliance_schedule_create_failed' })
  }
})

router.patch('/schedules/:id', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const cfg: any = await pickSchedule(orgId, req.body)
    if (req.body?.nextDueAt) {
      const d = new Date(req.body.nextDueAt)
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'invalid_value' })
      cfg.nextDueAt = d
    }
    const r = await ComplianceSchedule.findOneAndUpdate({ _id: req.params.id, orgId }, cfg)
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[compliance schedule patch]', err)
    res.status(400).json({ error: 'compliance_schedule_update_failed' })
  }
})

router.post('/schedules/:id/deactivate', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await ComplianceSchedule.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { active: false })
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[compliance schedule deactivate]', err)
    res.status(400).json({ error: 'compliance_schedule_deactivate_failed' })
  }
})

// ── logs (registers) ────────────────────────────────────────────────────────────
router.get('/logs', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const q: any = { orgId }
    if (isType(req.query.type)) q.type = req.query.type
    if (req.query.from || req.query.to) {
      q.performedAt = {}
      if (req.query.from) q.performedAt.$gte = new Date(req.query.from as string)
      if (req.query.to) q.performedAt.$lte = new Date(req.query.to as string)
    }
    const rows = await ComplianceLog.find(q).sort({ performedAt: -1 }).limit(500).lean()
    const canMoney = isPlantManager(res)
    res.json({ logs: rows.map(r => serializeLog(r, canMoney)) })
  } catch (err) {
    console.error('[compliance logs list]', err)
    res.status(400).json({ error: 'compliance_logs_failed' })
  }
})

// Record an entry. Completing a scheduled item advances its next-due date. Ad-hoc entries (no
// scheduleId — a reactive repair, a pest sighting) are allowed too. A worker may only log against a
// schedule assigned to them; managers may log anything (incl. ad-hoc / on behalf).
router.post('/logs', requireAuth, async (req, res) => {
  try {
    const orgId = res.locals.orgId
    const b = req.body ?? {}
    if (!isType(b.type)) return res.status(400).json({ error: 'invalid_value' })
    const type = b.type as ComplianceType

    let schedule: any = null
    if (b.scheduleId) {
      if (!mongoose.isValidObjectId(b.scheduleId)) return res.status(400).json({ error: 'invalid_value' })
      schedule = await ComplianceSchedule.findOne({ _id: b.scheduleId, orgId })
      if (!schedule) return res.status(404).json({ error: 'not_found' })
      const owns = schedule.get('assignedTo') === res.locals.uid
      if (!owns && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
    } else if (!canManage(res)) {
      // Ad-hoc entries (no schedule) are a managerial action.
      return res.status(403).json({ error: 'forbidden' })
    }

    const performedAt = b.performedAt ? new Date(b.performedAt) : new Date()
    if (isNaN(performedAt.getTime())) return res.status(400).json({ error: 'invalid_value' })

    const doc: any = {
      orgId, type,
      scheduleId: schedule?._id,
      target: (schedule?.get('target') || (typeof b.target === 'string' ? b.target.trim().slice(0, 160) : '')) as string,
      equipmentId: schedule?.get('equipmentId') || (mongoose.isValidObjectId(b.equipmentId) ? b.equipmentId : undefined),
      vendorId: schedule?.get('vendorId') || (mongoose.isValidObjectId(b.vendorId) ? b.vendorId : undefined),
      performedAt,
      performedBy: res.locals.uid,
      performedByName: res.locals.displayName || '',
      externalPerformer: typeof b.externalPerformer === 'string' ? b.externalPerformer.trim().slice(0, 120) : '',
      result: b.result === 'fail' ? 'fail' : 'ok',
      notes: typeof b.notes === 'string' ? b.notes.trim().slice(0, 1000) : '',
      details: pickDetails(type, b.details),
      photos: pickPhotos(b.photos, res.locals.uid),
      createdBy: res.locals.uid,
    }
    const log = await ComplianceLog.create(doc)

    // Advance the schedule so the next occurrence is queued.
    if (schedule) {
      schedule.set('lastCompletedAt', performedAt)
      schedule.set('nextDueAt', advanceDue(performedAt, schedule.get('frequency'), schedule.get('intervalDays')))
      await schedule.save()
    }

    // A failed check is worth surfacing to managers immediately.
    if (doc.result === 'fail') {
      await emitFlag({
        orgId, type: 'compliance_fail', source: 'compliance', severity: 'warning',
        audience: MGR, createdBy: res.locals.uid,
        message: `${type} check recorded a FAIL: ${doc.target || doc.notes || 'see log'}.`,
        payload: { logId: String(log._id), type },
      })
    }
    res.json({ id: log._id })
  } catch (err) {
    console.error('[compliance log create]', err)
    res.status(400).json({ error: 'compliance_log_create_failed' })
  }
})

// Second-person sign-off (for schedules flagged requiresVerify). Managerial only.
router.post('/logs/:id/verify', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await ComplianceLog.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, verifiedAt: { $exists: false } },
      { verifiedBy: res.locals.uid, verifiedByName: res.locals.displayName || '', verifiedAt: new Date() },
    )
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[compliance verify]', err)
    res.status(400).json({ error: 'compliance_verify_failed' })
  }
})

// ── overdue sweep (cron + manual) ────────────────────────────────────────────────
// Mirrors /quality/qc-digest: a cron secret runs all orgs; a manager runs their own org.
router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await complianceOverdueSweepAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
    res.json(await complianceOverdueSweep(res.locals.orgId))
  })
})

export default router
