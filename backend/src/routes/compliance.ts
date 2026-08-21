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
  advanceDue, istStartOfToday, isPlantManager, stripCost, pickDetails, pickPhotos, personalNextDue,
  pickLabelList, pickChecklistState, pickAnswerState, pickIncident, fansOut, isAssignedToMe,
  COMPLIANCE_TYPES, FREQUENCIES, type ComplianceType,
} from '../services/compliance'
import { ROLES } from '../services/roles'
import { complianceOverdueSweep, complianceOverdueSweepAllOrgs } from '../services/complianceSweep'
import { upkeepDigestSweepAllOrgs } from '../services/upkeepDigest'
import { notifySendBack } from '../services/upkeepNotify'
import { grantExtension, complianceExpirySweepAllOrgs } from '../services/complianceExpiry'
import { verifierRoleFor, resolveVerifyTarget, myReworkItems, myIncidents } from '../services/complianceVerify'
import { pickMaterials } from '../services/incidents'
import { complianceSummary, attentionRows, byPerson, overdueDetail } from '../services/complianceDashboard'
import { complianceTaskList } from '../services/complianceTaskList'
import { verifyingNotDone } from '../services/complianceVerifyScope'

// Facility-compliance logs (Maintenance, Hygiene, Pest Control). One engine, three log types.
// Personal "My Compliance" is open to every authenticated user (they only ever see items assigned to
// them); the full registers + schedule setup are managerial. ₹ costs are plant_manager-only and
// stripped server-side for everyone else. Reactive/cost-bearing REPAIRS moved to the incident engine
// (routes/incidents.ts): a repair is now an unplanned-work ticket whose cost spawns an Expense.
const router = Router()

// Managers + supervisor + quality manager: view registers, verify, and configure schedules.
const MGR = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const canManage = (res: any) => MGR.some(r => hasRole(res, r))
const isType = (t: any): t is ComplianceType => COMPLIANCE_TYPES.includes(t)

// ── serialisation ───────────────────────────────────────────────────────────────
function serializeLog(doc: any, canMoney: boolean) {
  return { ...doc, details: stripCost(doc.details, canMoney) }
}

// ── personal view: my due today / overdue ────────────────────────────────────────
// Open to ALL authenticated roles — a worker sees only the schedules assigned to them.
router.get('/mine', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const uid = res.locals.uid
    const roles = (res.locals.roles as string[]) ?? []
    const start = istStartOfToday()
    const endOfToday = new Date(start.getTime() + 24 * 3600 * 1000)

    // Everything naming me directly, plus everything fanning out to any role I hold. Both the
    // multi-assign arrays and the legacy singular fields are matched — old documents only have the
    // latter, and no migration backfills them.
    const items = await ComplianceSchedule.find({
      orgId, active: true,
      $or: [
        { assignedTo: uid },
        { assignedUids: uid },
        ...(roles.length ? [{ assignedRole: { $in: roles } }, { assignedRoles: { $in: roles } }] : []),
      ],
    }).sort({ nextDueAt: 1 }).lean()

    // For fan-out schedules the due date is per-person: derived from MY last completion, not the
    // shared anchor. One grouped query gets my latest completion for each such schedule.
    const roleScheduleIds = (items as any[]).filter(s => fansOut(s)).map(s => s._id)
    const lastBySchedule = new Map<string, Date>()
    if (roleScheduleIds.length) {
      const grouped = await ComplianceLog.aggregate([
        { $match: { orgId, performedBy: uid, scheduleId: { $in: roleScheduleIds } } },
        { $group: { _id: '$scheduleId', last: { $max: '$performedAt' } } },
      ])
      for (const g of grouped) lastBySchedule.set(String(g._id), g.last)
    }

    // A worker only ever sees what is actionable NOW: due today, or still outstanding from an
    // earlier day. Not-yet-due schedules are deliberately withheld — showing a week of future
    // work clutters the floor list and makes it unclear what actually needs doing today.
    const overdue: any[] = [], today: any[] = []
    for (const s of items as any[]) {
      const due = fansOut(s)
        ? personalNextDue(s, lastBySchedule.get(String(s._id)))
        : new Date(s.nextDueAt)
      // Override nextDueAt with the personal due so the worker's card shows THEIR next date.
      const item = { ...s, nextDueAt: due }
      if (due < start) overdue.push(item)
      else if (due < endOfToday) today.push(item)
    }
    const byDue = (a: any, b: any) => +new Date(a.nextDueAt) - +new Date(b.nextDueAt)
    overdue.sort(byDue); today.sort(byDue)

    // Rework and awaiting are per-person, derived from my own logs — not from schedule due dates.
    const rework = await myReworkItems(orgId, uid)

    // Tell the worker WHO will check their work before they record it. Resolved here rather than in
    // the browser because the ladder is server-side truth and must not be duplicated client-side.
    const myVerifier = verifierRoleFor(roles)
    // Per-schedule hint mirroring resolveVerifyTarget: named verifiers (excluding me) win over the
    // ladder, so the banner can never promise a different checker than the log will record. Returns
    // a role hint ('' when the ladder terminates) OR the named-verifier names.
    const hintFor = (s: any) => {
      if (!s?.requiresVerify) return { verifyRoleHint: '', verifyNamesHint: [] as string[] }
      const t = resolveVerifyTarget(s.verifierUids ?? [], s.verifierNames ?? [], uid, roles)
      return t.uids.length
        ? { verifyRoleHint: '', verifyNamesHint: t.names.filter(Boolean) }
        : { verifyRoleHint: myVerifier, verifyNamesHint: [] as string[] }
    }

    // The redo form must be identical to the original: checklist, questions and requiresVerify all
    // live on the schedule, not the failed log. One batched lookup (not per-item) attaches the parent
    // schedule to each rework entry so the frontend can render it and post scheduleId on redo.
    const reworkScheduleIds = [...new Set(rework.map((r: any) => String(r.scheduleId)).filter(Boolean))]
    const reworkSchedules = reworkScheduleIds.length
      ? await ComplianceSchedule.find({ _id: { $in: reworkScheduleIds }, orgId })
          .select('title target type checklist questions requiresVerify').lean()
      : []
    const scheduleById = new Map(reworkSchedules.map((s: any) => [String(s._id), s]))
    // Schedule may since have been deleted (deactivated ones are still found — no `active` filter
    // here). Degrade to no-schedule rather than dropping the rework item or crashing the endpoint.
    const reworkWithSchedule = rework.map((r: any) => {
      const s = scheduleById.get(String(r.scheduleId))
      return {
        ...r,
        schedule: s ? { ...s, ...hintFor(s) } : null,
      }
    })

    const awaiting = await ComplianceLog.find({ orgId, performedBy: uid, verifyState: 'awaiting' })
      .select('type target performedAt verifyRole verifyNames attempt').sort({ performedAt: -1 }).limit(20).lean()

    // Incidents never produce rework (see myReworkItems) — this is the reporter's ONLY window onto
    // what happened to something they reported, including a fail, so it never just vanishes.
    const incidents = await myIncidents(orgId, uid)

    const withHint = (arr: any[]) => arr.map(s => ({ ...s, ...hintFor(s) }))

    res.json({ overdue: withHint(overdue), today: withHint(today), rework: reworkWithSchedule, awaiting, incidents, upcoming: [] })
  } catch (err) {
    console.error('[compliance mine]', err)
    res.status(400).json({ error: 'compliance_mine_failed' })
  }
})

// Nav badge counts. Deliberately cheap and deliberately narrow: rework I owe, and work waiting on
// my role to verify. Routine due-today work is NOT counted — a permanently-lit badge means nothing.
router.get('/badge', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const roles = (res.locals.roles as string[]) ?? []
    const reworkItems = await myReworkItems(orgId, res.locals.uid)
    const rework = reworkItems.length
    // Per-type so each My Work queue (Maintenance / Hygiene / Pest) badges only its own rework.
    const reworkByType = { maintenance: 0, hygiene: 0, pest: 0, general: 0 }
    for (const r of reworkItems as { type?: keyof typeof reworkByType }[]) {
      if (r.type && r.type in reworkByType) reworkByType[r.type]++
    }
    // Work waiting on me: routed to a role I hold OR naming me as a verifier by uid (see /to-verify).
    const or: any[] = [{ verifyUids: res.locals.uid }]
    if (roles.length) or.push({ verifyRole: { $in: roles } })
    const toVerify = await ComplianceLog.countDocuments({
      orgId, verifyState: 'awaiting',
      performedBy: { $ne: res.locals.uid },   // never count my own work
      $or: or,
    })
    res.json({
      rework, toVerify,
      reworkMaintenance: reworkByType.maintenance,
      reworkHygiene: reworkByType.hygiene,
      reworkPest: reworkByType.pest,
      reworkGeneral: reworkByType.general,
    })
  } catch (err) {
    console.error('[compliance badge]', err)
    res.status(400).json({ error: 'compliance_badge_failed' })
  }
})

// "Who under my watch hasn't done their check yet" — occurrences NOT YET submitted, for schedules
// where the caller is the resolved verifier. Complements /to-verify (already-submitted) so a
// verifier's page is never just an empty "nothing awaiting you" when people are actually behind.
router.get('/verifying', requireAuth, async (_req, res) => {
  try {
    const rows = await verifyingNotDone(res.locals.orgId, res.locals.uid, (res.locals.roles as string[]) ?? [])
    res.json({ items: rows })
  } catch (err) {
    console.error('[compliance verifying]', err)
    res.status(400).json({ error: 'compliance_verifying_failed' })
  }
})

// The verify queue. Open to any authenticated user — what you see is scoped by the roles you hold,
// so a packer legitimately gets an empty list rather than a 403.
router.get('/to-verify', requireAuth, async (_req, res) => {
  try {
    const roles = (res.locals.roles as string[]) ?? []
    // Two ways an entry can wait on me: the ladder routed it to a role I hold, or a schedule named me
    // as a verifier by uid. A user with no roles can still be a named verifier, so uid always matches.
    const or: any[] = [{ verifyUids: res.locals.uid }]
    if (roles.length) or.push({ verifyRole: { $in: roles } })
    const items = await ComplianceLog.find({
      orgId: res.locals.orgId,
      verifyState: 'awaiting',
      performedBy: { $ne: res.locals.uid },
      $or: or,
    }).sort({ performedAt: 1 }).limit(100).lean()
    res.json({ items: items.map(i => serializeLog(i, isPlantManager(res))) })
  } catch (err) {
    console.error('[compliance to-verify]', err)
    res.status(400).json({ error: 'compliance_to_verify_failed' })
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

// Manager dashboard. Windowed like Daily Review so the date control is learned once. ₹ is NOT
// included here — maintenance cost is plant-manager-only everywhere else and would need gating.
router.get('/dashboard', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const now = new Date()
    // Bounded to 90 days — an unbounded `days` would let a caller force an arbitrarily large scan.
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7))
    const to = new Date(now.getTime() + 24 * 3600 * 1000)
    const from = new Date(now.getTime() - days * 24 * 3600 * 1000)
    const [summary, attention, people, overdue] = await Promise.all([
      complianceSummary(orgId, from, to),
      attentionRows(orgId, now),
      byPerson(orgId, from, to),
      overdueDetail(orgId, now),
    ])
    // `overdue` is the per-person list behind the "Not done" tile; its length is the honest count
    // (summary.notDone is the cheaper schedule-level number kept for Daily Review's tile).
    res.json({ days, summary, attention, people, overdue })
  } catch (err) {
    console.error('[compliance dashboard]', err)
    res.status(400).json({ error: 'compliance_dashboard_failed' })
  }
})

// The task register — "what's due/what happened" — behind the dashboard's date-window list.
// `window` picks a fixed IST-anchored range; a manager slices by today/tomorrow/next7/last7 rather
// than a free date picker, matching the app's other windowed-view convention.
const TASK_WINDOWS = ['today', 'tomorrow', 'next7', 'last7'] as const
router.get('/tasks', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const now = new Date()
    const start = istStartOfToday(now)
    const dayMs = 24 * 3600 * 1000
    const win = TASK_WINDOWS.includes(req.query.window as any) ? (req.query.window as typeof TASK_WINDOWS[number]) : 'today'
    const ranges: Record<typeof TASK_WINDOWS[number], [Date, Date]> = {
      today: [start, new Date(start.getTime() + dayMs)],
      tomorrow: [new Date(start.getTime() + dayMs), new Date(start.getTime() + 2 * dayMs)],
      next7: [start, new Date(start.getTime() + 7 * dayMs)],
      last7: [new Date(start.getTime() - 7 * dayMs), start],
    }
    const [from, to] = ranges[win]
    const tasks = await complianceTaskList(orgId, from, to, now)
    res.json({ window: win, from: from.toISOString(), to: to.toISOString(), tasks })
  } catch (err) {
    console.error('[compliance tasks]', err)
    res.status(400).json({ error: 'compliance_tasks_failed' })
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

// Normalise the assignment half of a schedule payload. `assignedUids`/`assignedNames` arrive as
// parallel arrays (name[i] describes uid[i]) and must stay aligned through de-duplication, so the
// two are filtered together rather than independently. Falls back to the legacy singular fields when
// the arrays are absent, which is what keeps an older client working against a new server.
const MAX_ASSIGNEES = 25
function pickAssignment(b: any): { uids: string[]; names: string[]; roles: string[] } {
  const rawUids: unknown[] = Array.isArray(b.assignedUids) ? b.assignedUids
    : (typeof b.assignedTo === 'string' && b.assignedTo ? [b.assignedTo] : [])
  const rawNames: unknown[] = Array.isArray(b.assignedNames) ? b.assignedNames
    : (typeof b.assignedToName === 'string' ? [b.assignedToName] : [])

  const uids: string[] = [], names: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rawUids.length && uids.length < MAX_ASSIGNEES; i++) {
    const u = rawUids[i]
    if (typeof u !== 'string' || !u.trim() || seen.has(u)) continue
    seen.add(u)
    uids.push(u)
    const n = rawNames[i]
    names.push(typeof n === 'string' ? n.trim().slice(0, 120) : '')
  }

  const rawRoles: unknown[] = Array.isArray(b.assignedRoles) ? b.assignedRoles
    : (typeof b.assignedRole === 'string' && b.assignedRole ? [b.assignedRole] : [])
  const roles = [...new Set(rawRoles.filter(
    (r): r is string => typeof r === 'string' && (ROLES as readonly string[]).includes(r),
  ))].slice(0, MAX_ASSIGNEES)

  return { uids, names, roles }
}

// Named verifiers — same parallel-array shape as pickAssignment. Uids are trusted from the assignee
// picker (not re-validated against Users here, mirroring assignment); a stale one is caught at display
// time as a reassign warning. Only meaningful when requiresVerify is on, but always allowlisted.
function pickVerifiers(b: any): { uids: string[]; names: string[] } {
  const rawUids: unknown[] = Array.isArray(b.verifierUids) ? b.verifierUids : []
  const rawNames: unknown[] = Array.isArray(b.verifierNames) ? b.verifierNames : []
  const uids: string[] = [], names: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rawUids.length && uids.length < MAX_ASSIGNEES; i++) {
    const u = rawUids[i]
    if (typeof u !== 'string' || !u.trim() || seen.has(u)) continue
    seen.add(u)
    uids.push(u)
    const n = rawNames[i]
    names.push(typeof n === 'string' ? n.trim().slice(0, 120) : '')
  }
  return { uids, names }
}

// Allowlist schedule config fields — never spread req.body.
async function pickSchedule(orgId: string, b: any) {
  const out: Record<string, unknown> = {}
  if (isType(b.type)) out.type = b.type
  if (typeof b.title === 'string' && b.title.trim()) out.title = b.title.trim().slice(0, 160)
  if (typeof b.target === 'string') out.target = b.target.trim().slice(0, 160)
  if (FREQUENCIES.includes(b.frequency)) out.frequency = b.frequency
  const iv = Number(b.intervalDays)
  if (b.intervalDays != null && Number.isFinite(iv) && iv > 0) out.intervalDays = iv
  out.checklist = pickLabelList(b.checklist)
  out.questions = pickLabelList(b.questions)
  out.materials = pickMaterials(b.materials)
  out.requiresVerify = !!b.requiresVerify
  // Named verifiers override the ladder for this schedule (see resolveVerifyTarget). Set on every
  // write so de-selecting really clears back to the ladder.
  const ver = pickVerifiers(b)
  out.verifierUids = ver.uids
  out.verifierNames = ver.names
  // Assignment: any number of named people plus any number of roles, each of whom owes their own
  // completion. Accepts the multi-assign arrays, falling back to the legacy singular fields so an
  // older client keeps working. Every field is set on every write so de-selecting really clears.
  const { uids, names, roles } = pickAssignment(b)
  out.assignedUids = uids
  out.assignedNames = names
  out.assignedRoles = roles
  // Mirror the first entry onto the legacy fields — pre-multi-assign readers still consult them.
  out.assignedTo = uids[0] ?? ''
  out.assignedToName = names[0] ?? ''
  out.assignedRole = roles[0] ?? ''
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

// Single log detail — the drill-down behind a "Needs your attention" row, so a manager can see WHY
// something failed or what a worker actually recorded (notes, checklist, answers, photos) instead of
// only a state pill. Managerial + ₹-gated exactly like the register list. Registered before POST
// /logs and after GET /logs so the `:id` param can't shadow the collection routes.
router.get('/logs/:id', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const log = await ComplianceLog.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean()
    if (!log) return res.status(404).json({ error: 'not_found' })
    res.json({ log: serializeLog(log, isPlantManager(res)) })
  } catch (err) {
    console.error('[compliance log detail]', err)
    res.status(400).json({ error: 'compliance_log_failed' })
  }
})

// SECURITY: the fields a schedule or managerial ad-hoc entry may set that an incident report must
// never carry — ₹ cost (inside `details`), vendor/equipment references, who did external work, and
// where it happened (`target`, which for an incident must come from the allowlisted `incident.location`
// alone — never a fallback to raw `b.target`). The incident branch returns FIRST and unconditionally,
// before touching `b` at all, so it can never be widened by accident: adding a new privileged field
// means adding a new read here, in the non-incident return, and whoever does that has to look at the
// incident return sitting right above it and decide whether it belongs there too. This is the only
// place these five fields are ever assigned onto a log.
function privilegedFields(isIncident: boolean, schedule: any, type: ComplianceType, b: any, incident: { location: string } | null) {
  if (isIncident) {
    // incident.location is already trimmed/capped by pickIncident — an empty location is a deliberate
    // empty target, not licence to fall through to attacker-controlled `b.target`.
    return { details: {}, externalPerformer: '', equipmentId: undefined, vendorId: undefined, target: incident?.location ?? '' }
  }
  return {
    details: pickDetails(type, b.details),
    externalPerformer: typeof b.externalPerformer === 'string' ? b.externalPerformer.trim().slice(0, 120) : '',
    equipmentId: schedule?.get('equipmentId') || (mongoose.isValidObjectId(b.equipmentId) ? b.equipmentId : undefined),
    vendorId: schedule?.get('vendorId') || (mongoose.isValidObjectId(b.vendorId) ? b.vendorId : undefined),
    target: (schedule?.get('target') || (typeof b.target === 'string' ? b.target.trim().slice(0, 160) : '')) as string,
  }
}

// Record an entry. Completing a scheduled item advances its next-due date. Ad-hoc entries (no
// scheduleId — a reactive repair, a pest sighting) are allowed too. A worker may only log against a
// schedule assigned to them; managers may log anything (incl. ad-hoc / on behalf).
router.post('/logs', requireAuth, async (req, res) => {
  try {
    const orgId = res.locals.orgId
    const b = req.body ?? {}
    if (!isType(b.type)) return res.status(400).json({ error: 'invalid_value' })
    const type = b.type as ComplianceType

    // Rework: a new attempt at work that failed. The parent must be MY failed log — a worker cannot
    // attach their entry to someone else's failure, or re-open something already redone. Resolved
    // FIRST, ahead of the schedule/incident/ad-hoc branch below, because naming my own failed log as
    // the parent IS the authority to redo it (reworkAuthorizes) — see there for why.
    let reworkParent: any = null
    if (b.reworkOfLogId) {
      if (!mongoose.isValidObjectId(b.reworkOfLogId)) return res.status(400).json({ error: 'invalid_value' })
      reworkParent = await ComplianceLog.findOne({
        // isIncident excluded: an incident is a report, never a work item to redo (myReworkItems
        // never offers one, so a request naming one as parent is not a legitimate redo).
        _id: b.reworkOfLogId, orgId, performedBy: res.locals.uid, verifyState: 'failed', isIncident: { $ne: true },
      }).select('attempt').lean()
      if (!reworkParent) return res.status(404).json({ error: 'not_found' })
      // The failed log is never mutated, so `verifyState: 'failed'` stays true even after it has
      // been redone — check for an existing successor explicitly (belt); the unique sparse index
      // on reworkOfLogId is the DB-level guarantee (braces) against a genuine concurrent double-redo.
      if (await ComplianceLog.exists({ orgId, reworkOfLogId: b.reworkOfLogId })) {
        return res.status(409).json({ error: 'already_redone' })
      }
    }
    // A verified parent failure authorises its own redo, full stop — do NOT also re-derive authority
    // from current schedule/role ownership below. Otherwise a worker whose role changes (or is
    // removed) between recording and redoing gets permanently 403'd on a legitimate rework: the
    // schedule no longer "owns" them, but they still own the failure they are redoing.
    const reworkAuthorizes = !!reworkParent

    let schedule: any = null
    let incident: { urgency: string; location: string } | null = null
    if (b.scheduleId) {
      if (!mongoose.isValidObjectId(b.scheduleId)) return res.status(400).json({ error: 'invalid_value' })
      schedule = await ComplianceSchedule.findOne({ _id: b.scheduleId, orgId })
      if (!schedule) return res.status(404).json({ error: 'not_found' })
      // I may log against it if it names me (directly or via any role I hold), OR I'm redoing my own
      // failed attempt at it (reworkAuthorizes — see above).
      const roles = (res.locals.roles as string[]) ?? []
      const owns = isAssignedToMe(schedule.toObject(), res.locals.uid, roles)
      if (!owns && !canManage(res) && !reworkAuthorizes) return res.status(403).json({ error: 'forbidden' })
    } else if (b.isIncident) {
      // An incident is a REPORT, open to every role: the person who spots a problem is usually not
      // the person authorised to log managerial work.
      incident = pickIncident(b.incident)
      if (!incident) return res.status(400).json({ error: 'invalid_value' })
    } else if (!canManage(res) && !reworkAuthorizes) {
      // A non-incident entry with no schedule is a managerial ad-hoc action.
      return res.status(403).json({ error: 'forbidden' })
    }

    const performedAt = b.performedAt ? new Date(b.performedAt) : new Date()
    if (isNaN(performedAt.getTime())) return res.status(400).json({ error: 'invalid_value' })

    const doc: any = {
      orgId, type,
      scheduleId: schedule?._id,
      isIncident: !!incident,
      incident: incident ?? undefined,
      performedAt,
      performedBy: res.locals.uid,
      performedByName: res.locals.displayName || '',
      // `result` is deprecated — the worker no longer grades their own work. The verifier's decision
      // lives in verifyState. Kept at 'ok' so historical readers of this field don't see a regression.
      result: 'ok',
      notes: typeof b.notes === 'string' ? b.notes.trim().slice(0, 1000) : '',
      // Labels come from the schedule, never the request — the client only chooses what was ticked.
      checklist: pickChecklistState(schedule?.get('checklist') ?? [], b.checklist),
      answers: pickAnswerState(schedule?.get('questions') ?? [], b.answers),
      photos: pickPhotos(b.photos, res.locals.uid),
      createdBy: res.locals.uid,
      ...privilegedFields(!!incident, schedule, type, b, incident),
    }
    // Verification is opt-in per schedule. Routing is resolved from the schedule's named verifiers if
    // any (excluding the performer), else the PERFORMER's roles via the ladder — never from the
    // request. Incidents have no schedule, so they always route via the ladder. If nothing resolves
    // (ladder terminates at plant manager, or the performer was the sole named verifier), the entry is
    // simply complete: there is nobody to escalate to.
    const performerRoles = (res.locals.roles as string[]) ?? []
    const requiresVerify = incident ? true : !!schedule?.get('requiresVerify')
    const target = requiresVerify
      ? resolveVerifyTarget(
          incident ? [] : (schedule?.get('verifierUids') ?? []),
          incident ? [] : (schedule?.get('verifierNames') ?? []),
          res.locals.uid, performerRoles,
        )
      : { uids: [], names: [], role: '' }
    doc.requiresVerify = requiresVerify
    doc.verifyRole = target.role
    doc.verifyUids = target.uids
    doc.verifyNames = target.names
    doc.verifyState = (target.role || target.uids.length) ? 'awaiting' : 'not_required'

    // reworkParent was already resolved (and existence/already-redone checked) above, before the
    // ownership branch — reuse it rather than re-querying.
    const attempt = reworkParent ? (Number(reworkParent.attempt) || 1) + 1 : 1
    if (reworkParent) doc.reworkOfLogId = b.reworkOfLogId
    doc.attempt = attempt
    let log
    try {
      log = await ComplianceLog.create(doc)
    } catch (e: any) {
      // Belt-and-braces: a genuinely concurrent second redo can slip past the pre-check above and hit
      // the unique index instead — same user-facing outcome, just decided by the database this time.
      if (e?.code === 11000) return res.status(409).json({ error: 'already_redone' })
      throw e
    }

    // Stop-work cannot wait for the nightly sweep — that is the entire meaning of the level.
    if (incident?.urgency === 'stop_work') {
      await emitFlag({
        orgId, type: 'compliance_incident', source: 'compliance', severity: 'critical',
        audience: MGR,
        message: `STOP WORK — ${incident.location || type} reported by ${res.locals.displayName || 'a worker'}: ${doc.notes || 'no detail given'}`,
        payload: { logId: String(log._id), type, urgency: incident.urgency },
        createdBy: res.locals.uid,
      })
    }

    // Advance the schedule so the next occurrence is queued — but ONLY when it belongs to exactly one
    // person. Fan-out schedules have no shared due state (each assignee's next-due comes from their
    // own logs), so advancing the shared date here would wrongly clear the item for everyone else.
    if (schedule && !fansOut(schedule.toObject())) {
      schedule.set('lastCompletedAt', performedAt)
      schedule.set('nextDueAt', advanceDue(performedAt, schedule.get('frequency'), schedule.get('intervalDays')))
      await schedule.save()
    }

    res.json({ id: log._id })
  } catch (err) {
    console.error('[compliance log create]', err)
    res.status(400).json({ error: 'compliance_log_create_failed' })
  }
})

// Second-person sign-off. The entry names the role that must act (resolved from the performer via
// the ladder at creation), so authority is checked against THAT role — not a generic manager tier.
// Self-verification is refused no matter how senior the caller: it defeats the entire control.
router.post('/logs/:id/verify', requireAuth, async (req, res) => {
  try {
    const decision = req.body?.decision
    if (decision !== 'pass' && decision !== 'fail') return res.status(400).json({ error: 'invalid_value' })
    // A failure is an instruction to redo work. Without a reason the worker cannot act on it.
    const failReason = typeof req.body?.failReason === 'string' ? req.body.failReason.trim().slice(0, 1000) : ''
    if (decision === 'fail' && !failReason) return res.status(400).json({ error: 'fail_reason_required' })

    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
    const log = await ComplianceLog.findOne({ _id: req.params.id, orgId: res.locals.orgId })
      .select('performedBy verifyState verifyRole verifyUids').lean()
    if (!log) return res.status(404).json({ error: 'not_found' })
    if ((log as any).verifyState !== 'awaiting') return res.status(409).json({ error: 'already_decided' })
    if ((log as any).performedBy === res.locals.uid) return res.status(403).json({ error: 'cannot_verify_own_work' })
    // Authority is EITHER: I'm a named verifier on this entry, OR I hold the role the ladder named.
    // A named-verifier entry has verifyRole '' — a senior manager who wasn't named cannot muscle in.
    const namedVerifier = Array.isArray((log as any).verifyUids) && (log as any).verifyUids.includes(res.locals.uid)
    if (!namedVerifier && !hasRole(res, (log as any).verifyRole)) return res.status(403).json({ error: 'forbidden' })

    // Conditional update = the fan-out race is decided by the database, not by read-then-write.
    const updated = await ComplianceLog.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, verifyState: 'awaiting' },
      {
        verifyState: decision === 'pass' ? 'passed' : 'failed',
        failReason: decision === 'fail' ? failReason : '',
        verifiedBy: res.locals.uid,
        verifiedByName: res.locals.displayName || '',
        verifiedAt: new Date(),
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'already_decided' })

    // A failure is a live quality signal, not a nightly digest item.
    if (decision === 'fail') {
      await emitFlag({
        orgId: res.locals.orgId, type: 'compliance_fail', source: 'compliance', severity: 'warning',
        audience: MGR,
        message: `${updated.get('target') || 'Compliance work'} failed verification — ${failReason}`,
        payload: { logId: String(updated._id), performedBy: updated.get('performedBy'), attempt: updated.get('attempt') },
        createdBy: res.locals.uid,
      })
      void notifySendBack({
        orgId: res.locals.orgId, uid: updated.get('performedBy'), source: 'compliance',
        sourceId: String(updated._id), label: updated.get('target') || updated.get('type'),
        reason: failReason, decidedByName: res.locals.displayName,
      })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[compliance verify]', err)
    res.status(400).json({ error: 'compliance_verify_failed' })
  }
})

// One-time, verifier-only grace extension on an about-to-expire item — either a never-logged
// occurrence (`scheduleId` + `uid` + `dueAt`) or a failed log sitting unredone (`logId`). See
// services/complianceExpiry.ts for the expiry mechanic this defuses.
router.post('/extend', requireAuth, async (req, res) => {
  try {
    const b = req.body ?? {}
    const { newDueAt } = await grantExtension({
      orgId: res.locals.orgId, actorUid: res.locals.uid, actorName: res.locals.displayName || '',
      actorRoles: (res.locals.roles as string[]) ?? [],
      scheduleId: typeof b.scheduleId === 'string' ? b.scheduleId : undefined,
      uid: typeof b.uid === 'string' ? b.uid : undefined,
      dueAt: typeof b.dueAt === 'string' ? new Date(b.dueAt) : undefined,
      logId: typeof b.logId === 'string' ? b.logId : undefined,
    })
    res.json({ newDueAt })
  } catch (err: any) {
    const code = err?.message
    if (code === 'forbidden') return res.status(403).json({ error: 'forbidden' })
    if (code === 'not_found') return res.status(404).json({ error: 'not_found' })
    if (code === 'already_extended') return res.status(409).json({ error: 'already_extended' })
    console.error('[compliance extend]', err)
    res.status(400).json({ error: 'compliance_extend_failed' })
  }
})

// ── overdue sweep (cron + manual) ────────────────────────────────────────────────
// Mirrors /quality/qc-digest: a cron secret runs all orgs; a manager runs their own org.
router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    // The board sweep (raises flags) and the expiry sweep (auto-expire, advance schedules) run
    // first, then the digest emails read that same state. Each later step is best-effort — its
    // failure must not fail the ones before it.
    const results = await complianceOverdueSweepAllOrgs()
    await complianceExpirySweepAllOrgs().catch(err => console.error('[compliance expiry sweep]', err))
    const digest = await upkeepDigestSweepAllOrgs().catch(err => {
      console.error('[upkeep digest sweep]', err)
      return { orgs: 0, managerEmailsSent: 0, personalEmailsSent: 0 }
    })
    res.json({ results, digest })
    return
  }
  requireAuth(req, res, async () => {
    if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
    res.json(await complianceOverdueSweep(res.locals.orgId))
  })
})

export default router
