import { Router, Response } from 'express'
import mongoose from 'mongoose'
import Incident from '../models/Incident'
import Vendor from '../models/Vendor'
import User from '../models/User'
import Organization from '../models/Organization'
import { requireAuth, hasRole, hasMoneyAccess } from '../middleware/auth'
import { emitFlag } from '../services/flags'
import { isPlantManager, isAssignedToMe } from '../services/compliance'
import { verifierRoleFor } from '../services/complianceVerify'
import {
  pickIncidentReport, pickAssignment, pickAction, pickMaterials, spawnExpenseFromIncident,
} from '../services/incidents'
import { notifySendBack, notifyNudge } from '../services/upkeepNotify'

// Incidents — unplanned facility work (a reported problem, or a reactive repair already done).
// Report is open to every role; triage is managerial; the assigned doer records an action; a
// ladder-routed verifier reviews it (approve / rework / reject). Any cost on the accepted action
// spawns an Expense that runs the existing money review. ₹ is plant_manager-only and stripped here
// for everyone else. See models/Incident.ts for the lifecycle diagram.
const router = Router()

// A bare location ("Milling room") tells a notification recipient WHERE, not WHAT — the actual
// problem lives in `notes`. Used everywhere an incident notification message is built so "what's
// this about" never requires opening the app first.
function incidentLabel(incident: { location?: string; type?: string; notes?: string }): string {
  const where = incident.location || incident.type || 'Incident'
  const what = (incident.notes || '').trim()
  return what ? `${where} — ${what.slice(0, 100)}` : where
}

// Managers + supervisor + quality manager: triage + view the register.
const MGR = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const canManage = (res: Response) => MGR.some(r => hasRole(res, r))
// Reactive repair "already fixed it, here's the bill" — supervisors + managers, never floor workers.
const REPAIR_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const canRepair = (res: Response) => REPAIR_ROLES.some(r => hasRole(res, r))

// ── serialisation ─────────────────────────────────────────────────────────────────
// Strip every ₹ field (action cost, material line costs) for non-plant_manager readers.
function serialize(doc: any, canMoney: boolean) {
  const stripMats = (mats: any[]) => (mats ?? []).map((m: any) => canMoney ? m : { ...m, cost: undefined })
  return {
    ...doc,
    materials: stripMats(doc.materials),
    actions: (doc.actions ?? []).map((a: any) => ({
      ...a,
      cost: canMoney ? a.cost : undefined,
      materials: stripMats(a.materials),
    })),
  }
}

const isPilotOrg = (org: any) => org?.settings?.mode === 'pilot'
async function orgIsTest(orgId: string): Promise<boolean> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.mode').lean() as any
  return isPilotOrg(org)
}

// ── report (any authenticated role) ────────────────────────────────────────────────
// A plain report → status 'reported', awaiting triage. A supervisor+ may instead log a reactive
// repair already done (`resolved: true` + an action) → born 'approved', skipping triage and
// work-review; its cost (if any) spawns the Expense immediately.
router.post('/', requireAuth, async (req, res) => {
  try {
    const orgId = res.locals.orgId
    const b = req.body ?? {}
    const report = pickIncidentReport(b, res.locals.uid)
    if (!report) return res.status(400).json({ error: 'invalid_value' })
    const now = new Date()
    const isTest = await orgIsTest(orgId)

    const resolved = b.resolved === true
    if (resolved) {
      // Reactive repair: work already happened, logged by a supervisor. No triage, no work-review.
      if (!canRepair(res)) return res.status(403).json({ error: 'forbidden' })
      const action = pickAction(b.action ?? b, res.locals.uid, res.locals.displayName || '')
      const doc: any = {
        orgId, type: report.type, status: 'approved',
        reportedBy: res.locals.uid, reportedByName: res.locals.displayName || '', reportedAt: now,
        location: report.location, urgency: report.urgency, notes: report.notes, photos: report.photos,
        triagedBy: res.locals.uid, triagedByName: res.locals.displayName || '', triagedAt: now,
        actions: [action], attempt: 1,
        reviewRole: '', reviewUids: [], reviewNames: [],
        reviewedBy: res.locals.uid, reviewedByName: res.locals.displayName || '', reviewedAt: now,
        timeline: [
          { event: 'reported', by: res.locals.uid, byName: res.locals.displayName || '', at: now },
          { event: 'action_recorded', by: res.locals.uid, byName: res.locals.displayName || '', at: now },
          { event: 'approved', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: 'Logged as already resolved' },
        ],
        isTest, createdBy: res.locals.uid,
      }
      const incident = await Incident.create(doc)
      await maybeSpawnExpense(res, incident, action)
      return res.status(201).json({ id: incident._id })
    }

    const doc: any = {
      orgId, type: report.type, status: 'reported',
      reportedBy: res.locals.uid, reportedByName: res.locals.displayName || '', reportedAt: now,
      location: report.location, urgency: report.urgency, notes: report.notes, photos: report.photos,
      timeline: [{ event: 'reported', by: res.locals.uid, byName: res.locals.displayName || '', at: now }],
      isTest, createdBy: res.locals.uid,
    }
    const incident = await Incident.create(doc)

    // Stop-work cannot wait for anyone to open a queue — raise the alarm now.
    if (report.urgency === 'stop_work') {
      await emitFlag({
        orgId, type: 'compliance_incident', source: 'compliance', severity: 'critical',
        audience: MGR,
        message: `STOP WORK — ${report.location || report.type} reported by ${res.locals.displayName || 'a worker'}: ${report.notes || 'no detail given'}`,
        payload: { incidentId: String(incident._id), type: report.type, urgency: report.urgency },
        createdBy: res.locals.uid,
      })
    }
    res.status(201).json({ id: incident._id })
  } catch (err) {
    console.error('[incident report]', err)
    res.status(400).json({ error: 'incident_report_failed' })
  }
})

// ── manager register / triage queue ─────────────────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const q: any = { orgId }
    const status = req.query.status
    if (typeof status === 'string' && status && status !== 'all') {
      // `open` = everything not yet terminal; `all` (or absent) = no filter; else an exact status.
      if (status === 'open') q.status = { $in: ['reported', 'assigned', 'awaiting_review', 'rework'] }
      else q.status = status
    }
    const rows = await Incident.find(q).sort({ reportedAt: -1 }).limit(500).lean()
    res.json({ incidents: rows.map(r => serialize(r, isPlantManager(res))) })
  } catch (err) {
    console.error('[incident list]', err)
    res.status(400).json({ error: 'incident_list_failed' })
  }
})

// ── personal view: assigned to me + reported by me ───────────────────────────────────
// Open to all authenticated roles. `assigned` = actionable now (assigned or sent back for rework);
// `reported` = a recent window of what I filed, whatever its outcome, so a dismissal never just
// vanishes on me.
router.get('/mine', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const uid = res.locals.uid
    const roles = (res.locals.roles as string[]) ?? []
    const assignOr: any[] = [{ assignedUids: uid }]
    if (roles.length) assignOr.push({ assignedRoles: { $in: roles } })
    const [assigned, reported] = await Promise.all([
      Incident.find({ orgId, status: { $in: ['assigned', 'rework'] }, $or: assignOr })
        .sort({ reportedAt: 1 }).limit(100).lean(),
      Incident.find({ orgId, reportedBy: uid }).sort({ reportedAt: -1 }).limit(15).lean(),
    ])
    const canMoney = isPlantManager(res)
    res.json({
      assigned: assigned.map(r => serialize(r, canMoney)),
      reported: reported.map(r => serialize(r, canMoney)),
    })
  } catch (err) {
    console.error('[incident mine]', err)
    res.status(400).json({ error: 'incident_mine_failed' })
  }
})

// ── work-review queue (any authenticated user; scoped by role held) ──────────────────
router.get('/to-review', requireAuth, async (_req, res) => {
  try {
    const roles = (res.locals.roles as string[]) ?? []
    const or: any[] = [{ reviewUids: res.locals.uid }]
    if (roles.length) or.push({ reviewRole: { $in: roles } })
    const items = await Incident.find({
      orgId: res.locals.orgId, status: 'awaiting_review',
      'actions.by': { $ne: res.locals.uid },   // never review my own work (belt; enforced again on decide)
      $or: or,
    }).sort({ reportedAt: 1 }).limit(100).lean()
    // A rework redo can leave a stale actions[0].by match; filter precisely on the LATEST action's doer.
    const mine = items.filter((i: any) => (i.actions?.[i.actions.length - 1]?.by) !== res.locals.uid)
    res.json({ items: mine.map(i => serialize(i, isPlantManager(res))) })
  } catch (err) {
    console.error('[incident to-review]', err)
    res.status(400).json({ error: 'incident_to_review_failed' })
  }
})

// Badge counts: incidents to triage (managers), assigned to me, and awaiting my review.
router.get('/badge', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const uid = res.locals.uid
    const roles = (res.locals.roles as string[]) ?? []
    const assignOr: any[] = [{ assignedUids: uid }]
    if (roles.length) assignOr.push({ assignedRoles: { $in: roles } })
    const reviewOr: any[] = [{ reviewUids: uid }]
    if (roles.length) reviewOr.push({ reviewRole: { $in: roles } })
    const [toTriage, assigned, toReview] = await Promise.all([
      canManage(res) ? Incident.countDocuments({ orgId, status: 'reported' }) : Promise.resolve(0),
      Incident.countDocuments({ orgId, status: { $in: ['assigned', 'rework'] }, $or: assignOr }),
      Incident.countDocuments({ orgId, status: 'awaiting_review', 'actions.by': { $ne: uid }, $or: reviewOr }),
    ])
    res.json({ toTriage, assigned, toReview })
  } catch (err) {
    console.error('[incident badge]', err)
    res.status(400).json({ error: 'incident_badge_failed' })
  }
})

// ── triage (managerial) ──────────────────────────────────────────────────────────────
router.post('/:id/triage', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const decision = req.body?.decision
    const now = new Date()
    const who = { by: res.locals.uid, byName: res.locals.displayName || '', at: now }

    if (decision === 'dismiss') {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : ''
      if (!reason) return res.status(400).json({ error: 'reason_required' })
      const updated = await Incident.findOneAndUpdate(
        { _id: req.params.id, orgId, status: 'reported' },
        {
          $set: { status: 'dismissed', dismissReason: reason, triagedBy: who.by, triagedByName: who.byName, triagedAt: now },
          $push: { timeline: { event: 'triaged_dismissed', ...who, note: reason } },
        },
        { new: true },
      )
      if (!updated) return res.status(409).json({ error: 'not_triageable' })
      return res.json({ ok: true })
    }

    if (decision === 'assign') {
      const { uids, names, roles } = pickAssignment(req.body)
      if (!uids.length && !roles.length) return res.status(400).json({ error: 'assignee_required' })
      const materials = pickMaterials(req.body?.materials)
      const updated = await Incident.findOneAndUpdate(
        { _id: req.params.id, orgId, status: 'reported' },
        {
          $set: {
            status: 'assigned',
            assignedUids: uids, assignedNames: names, assignedRoles: roles, materials,
            triagedBy: who.by, triagedByName: who.byName, triagedAt: now,
          },
          $push: { timeline: { event: 'triaged_assigned', ...who } },
        },
        { new: true },
      )
      if (!updated) return res.status(409).json({ error: 'not_triageable' })
      return res.json({ ok: true })
    }

    return res.status(400).json({ error: 'invalid_value' })
  } catch (err) {
    console.error('[incident triage]', err)
    res.status(400).json({ error: 'incident_triage_failed' })
  }
})

// ── reassign (managerial) ────────────────────────────────────────────────────────────
// Hand an assigned-but-stalled incident to someone else. Only valid pre-review (assigned/rework —
// once an action is recorded and awaiting sign-off, there's nothing left to reassign). Always
// resets status to 'assigned': a reassignment starts the doing phase fresh for the new owner, the
// prior assignee's rework instruction doesn't carry over to someone who never made that mistake.
router.post('/:id/reassign', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const { uids, names, roles } = pickAssignment(req.body)
    if (!uids.length && !roles.length) return res.status(400).json({ error: 'assignee_required' })
    const now = new Date()
    const who = { by: res.locals.uid, byName: res.locals.displayName || '', at: now }
    const updated = await Incident.findOneAndUpdate(
      { _id: req.params.id, orgId, status: { $in: ['assigned', 'rework'] } },
      {
        $set: { status: 'assigned', assignedUids: uids, assignedNames: names, assignedRoles: roles },
        $push: { timeline: { event: 'reassigned', ...who } },
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_reassignable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[incident reassign]', err)
    res.status(400).json({ error: 'incident_reassign_failed' })
  }
})

// ── nudge (managerial) ───────────────────────────────────────────────────────────────
// Remind the CURRENT assignee(s) — no ownership change. Resolves named uids plus every active
// member of any assigned role (a role-fanned assignment has no single "the assignee").
router.post('/:id/nudge', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const incident = await Incident.findOne({ _id: req.params.id, orgId, status: { $in: ['assigned', 'rework'] } })
      .select('location type notes assignedUids assignedRoles').lean() as any
    if (!incident) return res.status(409).json({ error: 'not_nudgeable' })
    const roleUids: string[] = incident.assignedRoles?.length
      ? (await User.find({ orgId, isActive: true, roles: { $in: incident.assignedRoles } }).select('firebaseUid').lean())
          .map((u: any) => u.firebaseUid)
      : []
    const uids = [...new Set([...(incident.assignedUids ?? []), ...roleUids])]
    const now = new Date()
    await Incident.updateOne(
      { _id: req.params.id, orgId },
      { $push: { timeline: { event: 'nudged', by: res.locals.uid, byName: res.locals.displayName || '', at: now } } },
    )
    void notifyNudge(orgId, uids, String(req.params.id), incidentLabel(incident), res.locals.displayName || 'A manager')
    res.json({ ok: true, notified: uids.length })
  } catch (err) {
    console.error('[incident nudge]', err)
    res.status(400).json({ error: 'incident_nudge_failed' })
  }
})

// ── record an action (assigned doer, or a manager) ───────────────────────────────────
router.post('/:id/action', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const roles = (res.locals.roles as string[]) ?? []
    const incident = await Incident.findOne({ _id: req.params.id, orgId })
    if (!incident) return res.status(404).json({ error: 'not_found' })
    if (!['assigned', 'rework'].includes(incident.get('status'))) return res.status(409).json({ error: 'not_actionable' })
    const owns = isAssignedToMe(incident.toObject() as any, res.locals.uid, roles)
    if (!owns && !canManage(res)) return res.status(403).json({ error: 'forbidden' })

    const action = pickAction(req.body, res.locals.uid, res.locals.displayName || '')
    // Who reviews it: resolved from THIS doer's role via the ladder. '' → nobody above → auto-approve.
    const reviewRole = verifierRoleFor(roles)
    const now = new Date()
    const who = { by: res.locals.uid, byName: res.locals.displayName || '', at: now }
    const autoApprove = !reviewRole

    const set: any = {
      status: autoApprove ? 'approved' : 'awaiting_review',
      reviewRole, reviewUids: [], reviewNames: [],
    }
    const timeline: any[] = [{ event: 'action_recorded', ...who }]
    if (autoApprove) {
      set.reviewedBy = res.locals.uid; set.reviewedByName = res.locals.displayName || ''; set.reviewedAt = now
      timeline.push({ event: 'approved', ...who, note: 'No reviewer above doer' })
    }

    const updated = await Incident.findOneAndUpdate(
      { _id: incident._id, orgId, status: { $in: ['assigned', 'rework'] } },
      { $set: set, $push: { actions: action, timeline: { $each: timeline } }, $inc: { attempt: 1 } },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_actionable' })
    if (autoApprove) await maybeSpawnExpense(res, updated, action)
    res.json({ ok: true })
  } catch (err) {
    console.error('[incident action]', err)
    res.status(400).json({ error: 'incident_action_failed' })
  }
})

// ── work review (routed verifier) ────────────────────────────────────────────────────
router.post('/:id/review', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const decision = req.body?.decision
    if (!['approve', 'rework', 'reject'].includes(decision)) return res.status(400).json({ error: 'invalid_value' })
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : ''
    if ((decision === 'rework' || decision === 'reject') && !reason) return res.status(400).json({ error: 'reason_required' })

    const incident = await Incident.findOne({ _id: req.params.id, orgId })
      .select('status reviewRole reviewUids actions').lean() as any
    if (!incident) return res.status(404).json({ error: 'not_found' })
    if (incident.status !== 'awaiting_review') return res.status(409).json({ error: 'already_decided' })
    const latestDoer = incident.actions?.[incident.actions.length - 1]?.by
    if (latestDoer === res.locals.uid) return res.status(403).json({ error: 'cannot_review_own_work' })
    const namedReviewer = Array.isArray(incident.reviewUids) && incident.reviewUids.includes(res.locals.uid)
    if (!namedReviewer && !hasRole(res, incident.reviewRole)) return res.status(403).json({ error: 'forbidden' })

    const now = new Date()
    const who = { by: res.locals.uid, byName: res.locals.displayName || '', at: now }
    const nextStatus = decision === 'approve' ? 'approved' : decision === 'rework' ? 'rework' : 'rejected'
    const event = decision === 'approve' ? 'approved' : decision === 'rework' ? 'sent_for_rework' : 'rejected'

    const updated = await Incident.findOneAndUpdate(
      { _id: req.params.id, orgId, status: 'awaiting_review' },
      {
        $set: {
          status: nextStatus, reviewReason: decision === 'approve' ? '' : reason,
          reviewedBy: res.locals.uid, reviewedByName: res.locals.displayName || '', reviewedAt: now,
        },
        $push: { timeline: { event, ...who, note: reason } },
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'already_decided' })

    if (decision === 'approve') {
      const latest = (updated.get('actions') as any[])?.[(updated.get('actions') as any[]).length - 1]
      await maybeSpawnExpense(res, updated, latest)
    } else {
      // A failed/void action is a live signal for managers, mirroring compliance_fail.
      await emitFlag({
        orgId, type: 'compliance_fail', source: 'compliance', severity: 'warning',
        audience: MGR,
        message: `Incident ${updated.get('location') || updated.get('type')} ${decision === 'rework' ? 'sent for rework' : 'rejected'} — ${reason}`,
        payload: { incidentId: String(updated._id), decision },
        createdBy: res.locals.uid,
      })
      if (decision === 'rework') {
        const latestDoerUid = (updated.get('actions') as any[])?.[(updated.get('actions') as any[]).length - 1]?.by
        void notifySendBack({
          orgId, uid: latestDoerUid, source: 'incident', sourceId: String(updated._id),
          label: incidentLabel(updated.toObject()), reason, decidedByName: res.locals.displayName,
        })
      }
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[incident review]', err)
    res.status(400).json({ error: 'incident_review_failed' })
  }
})

// Spawn the money-review Expense from an accepted action, idempotently (once per incident). Records
// the linkage + a timeline note. Failures here must not roll back the approval — the work IS done;
// a missing expense is a lesser, recoverable problem, logged for follow-up.
async function maybeSpawnExpense(res: Response, incident: any, action: any) {
  try {
    if (incident.get('expenseId')) return
    if (!action || Number(action.cost) <= 0) return
    const expenseId = await spawnExpenseFromIncident({
      orgId: res.locals.orgId,
      incident: { _id: incident._id, type: incident.get('type'), location: incident.get('location') },
      action,
      actorUid: res.locals.uid,
      actorName: res.locals.displayName || '',
      trusted: hasMoneyAccess(res),
      isTest: !!incident.get('isTest'),
    })
    if (expenseId) {
      await Incident.updateOne(
        { _id: incident._id, expenseId: { $exists: false } },
        {
          $set: { expenseId },
          $push: { timeline: { event: 'expense_created', by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } },
        },
      )
    }
  } catch (err) {
    console.error('[incident expense spawn]', err)
  }
}

export default router
