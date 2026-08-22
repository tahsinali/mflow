import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import ComplianceExtension from '../models/ComplianceExtension'
import Organization from '../models/Organization'
import User from '../models/User'
import {
  istStartOfToday, advanceDue, personalNextDue, fansOut, assignedUidsOf, assignedRolesOf,
} from './compliance'
import { resolveVerifyTarget } from './complianceVerify'
import { notifyMissed } from './upkeepNotify'

// "Keeping a recurring check open and reminding people about it forever is meaningless" — an
// occurrence nobody ever logs, or a failed log nobody ever redoes, expires GRACE_DAYS past its
// due date. A verifier can grant exactly one 3-day extension per occurrence (enforced by
// ComplianceExtension's unique index, not a pre-check). After that, or by default, it expires:
// recorded as a real `verifyState: 'missed'` outcome, never silently dropped.
export const GRACE_DAYS = 3
const DAY_MS = 24 * 3600 * 1000

export const occurrenceKey = (scheduleId: string, uid: string, due: Date) =>
  `${scheduleId}|${uid}|${due.toISOString().slice(0, 10)}`
export const reworkKey = (logId: string) => `log:${logId}`

async function effectiveDue(orgId: string, key: string, due: Date): Promise<Date> {
  const ext = await ComplianceExtension.findOne({ orgId, key }).select('newDueAt').lean() as any
  return ext ? new Date(ext.newDueAt) : due
}

// Verifier-only, one-time. Returns the new due date on success; throws a typed reason string the
// route can map to an HTTP status, matching this codebase's other service-throws-route-catches
// pattern (e.g. services/incidents.ts).
export async function grantExtension(opts: {
  orgId: string; actorUid: string; actorName: string; actorRoles: string[]
  scheduleId?: string; uid?: string; dueAt?: Date   // occurrence
  logId?: string                                     // rework
}): Promise<{ newDueAt: Date }> {
  const now = new Date()
  let key: string, due: Date, allowed: boolean

  if (opts.logId) {
    const log = await ComplianceLog.findOne({ _id: opts.logId, orgId: opts.orgId })
      .select('verifyState verifiedAt verifyRole verifyUids performedBy').lean() as any
    if (!log || log.verifyState !== 'failed') throw new Error('not_found')
    key = reworkKey(opts.logId)
    due = new Date(log.verifiedAt)
    const namedVerifier = Array.isArray(log.verifyUids) && log.verifyUids.includes(opts.actorUid)
    allowed = namedVerifier || opts.actorRoles.includes(log.verifyRole)
  } else {
    if (!opts.scheduleId || !opts.uid || !opts.dueAt) throw new Error('invalid_value')
    const [schedule, owner] = await Promise.all([
      ComplianceSchedule.findOne({ _id: opts.scheduleId, orgId: opts.orgId }).select('verifierUids verifierNames requiresVerify').lean() as any,
      User.findOne({ orgId: opts.orgId, firebaseUid: opts.uid }).select('roles').lean() as any,
    ])
    if (!schedule) throw new Error('not_found')
    key = occurrenceKey(opts.scheduleId, opts.uid, opts.dueAt)
    due = opts.dueAt
    // Who verifies THIS OCCURRENCE'S OWNER's work — resolveVerifyTarget's third/fourth args are the
    // performer's identity, i.e. the worker who owes the check, never the caller trying to extend it.
    const target = resolveVerifyTarget(schedule.verifierUids ?? [], schedule.verifierNames ?? [], opts.uid, owner?.roles ?? [])
    allowed = target.uids.length ? target.uids.includes(opts.actorUid) : opts.actorRoles.includes(target.role)
  }
  if (!allowed) throw new Error('forbidden')

  const newDueAt = new Date(due.getTime() + GRACE_DAYS * DAY_MS)
  try {
    // Mongoose builds indexes in the background after model registration; on a brand-new collection
    // (as in a fresh test run) a `create()` racing that build can slip past the unique constraint
    // that makes "one-time only" actually enforced. `init()` is idempotent and cheap once built.
    await ComplianceExtension.init()
    await ComplianceExtension.create({
      orgId: opts.orgId, key, grantedAt: now, grantedBy: opts.actorUid, grantedByName: opts.actorName, newDueAt,
    })
  } catch (err: any) {
    if (err?.code === 11000) throw new Error('already_extended')
    throw err
  }
  return { newDueAt }
}

// Never-logged occurrences past due + grace: mint a synthetic 'missed' log (audit trail + a real
// input for the Hygiene Score) and let the schedule's due date catch up to TODAY — not to one
// period past the stale original due date. A schedule that's been overdue for months (this feature
// is going live on top of a plant that's been running for weeks already) must resolve in ONE sweep
// pass, not crawl forward a single period per nightly run for the next month generating a fresh
// "missed" notification every day along the way. For a single-owner schedule that's `nextDueAt =
// advanceDue(now, ...)` directly; for a fan-out schedule, personalNextDue derives from the synthetic
// log's own performedAt, so stamping THAT as `now` (not the stale due date) achieves the same catch-
// up. The original due date is preserved in the note for audit purposes, not lost — just not used
// as the basis for what comes next.
async function expireOccurrences(orgId: string, now: Date): Promise<void> {
  const start = istStartOfToday(now)
  const schedules = await ComplianceSchedule.find({ orgId, active: true }).lean()
  const single = (schedules as any[]).filter(s => !fansOut(s))
  const fan = (schedules as any[]).filter(s => fansOut(s))
  const dueLabel = (d: Date) => d.toISOString().slice(0, 10)

  for (const s of single) {
    const due = new Date(s.nextDueAt)
    if (due >= start) continue
    const key = occurrenceKey(String(s._id), assignedUidsOf(s)[0] || '', due)
    const eff = await effectiveDue(orgId, key, due)
    if (now.getTime() - eff.getTime() < GRACE_DAYS * DAY_MS) continue
    const uid = assignedUidsOf(s)[0] || ''
    await ComplianceLog.create({
      orgId, type: s.type, scheduleId: s._id, target: s.target, performedAt: now,
      performedBy: uid, performedByName: s.assignedNames?.[0] || s.assignedToName || '',
      result: 'fail', notes: `Auto-expired — not completed within the grace window (was due ${dueLabel(eff)})`,
      verifyState: 'missed', expiredAt: now, createdBy: 'system',
    })
    await ComplianceSchedule.updateOne({ _id: s._id }, { nextDueAt: advanceDue(now, s.frequency, s.intervalDays) })
    if (uid) void notifyMissed(orgId, uid, String(s._id), s.title, eff)
  }

  if (!fan.length) return
  const fanIds = fan.map(s => s._id)
  const grouped = await ComplianceLog.aggregate([
    { $match: { orgId, scheduleId: { $in: fanIds }, performedBy: { $nin: [null, ''] } } },
    { $group: { _id: { s: '$scheduleId', u: '$performedBy' }, last: { $max: '$performedAt' } } },
  ])
  const lastByPair = new Map<string, Date>()
  for (const g of grouped) lastByPair.set(`${String(g._id.s)}|${g._id.u}`, g.last)
  const wantedRoles = new Set<string>(fan.flatMap(s => assignedRolesOf(s)))
  const usersByRole = new Map<string, { uid: string; name: string }[]>()
  if (wantedRoles.size) {
    const users = await User.find({ orgId, isActive: true, roles: { $in: [...wantedRoles] as any } })
      .select('firebaseUid displayName roles').lean()
    for (const u of users as any[]) for (const r of u.roles || []) {
      if (!wantedRoles.has(r)) continue
      if (!usersByRole.has(r)) usersByRole.set(r, [])
      usersByRole.get(r)!.push({ uid: u.firebaseUid, name: u.displayName || u.firebaseUid })
    }
  }
  for (const s of fan) {
    const people = new Map<string, string>()
    const uids = assignedUidsOf(s), names = (s.assignedNames as string[]) || []
    uids.forEach((u, i) => { if (u) people.set(u, names[i] || s.assignedToName || u) })
    for (const r of assignedRolesOf(s)) for (const m of usersByRole.get(r) || []) if (!people.has(m.uid)) people.set(m.uid, m.name)
    for (const [uid, name] of people) {
      const due = personalNextDue(s, lastByPair.get(`${String(s._id)}|${uid}`))
      if (due >= start) continue
      const key = occurrenceKey(String(s._id), uid, due)
      const eff = await effectiveDue(orgId, key, due)
      if (now.getTime() - eff.getTime() < GRACE_DAYS * DAY_MS) continue
      await ComplianceLog.create({
        orgId, type: s.type, scheduleId: s._id, target: s.target, performedAt: now,
        performedBy: uid, performedByName: name,
        result: 'fail', notes: `Auto-expired — not completed within the grace window (was due ${dueLabel(eff)})`,
        verifyState: 'missed', expiredAt: now, createdBy: 'system',
      })
      void notifyMissed(orgId, uid, String(s._id), s.title, eff)
    }
  }
}

// Failed logs sitting unredone: past verifiedAt + grace (accounting for an extension) with no
// successor log — the same "no rework points at me" check myReworkItems already uses.
async function expireStaleRework(orgId: string, now: Date): Promise<void> {
  const failed = await ComplianceLog.find({ orgId, verifyState: 'failed', isIncident: { $ne: true } })
    .select('target type performedBy verifiedAt').lean()
  if (!failed.length) return
  const redone = await ComplianceLog.find({ orgId, reworkOfLogId: { $in: failed.map((f: any) => f._id) } })
    .select('reworkOfLogId').lean()
  const done = new Set(redone.map((r: any) => String(r.reworkOfLogId)))
  for (const f of failed as any[]) {
    if (done.has(String(f._id))) continue
    const key = reworkKey(String(f._id))
    const eff = await effectiveDue(orgId, key, new Date(f.verifiedAt))
    if (now.getTime() - eff.getTime() < GRACE_DAYS * DAY_MS) continue
    await ComplianceLog.updateOne({ _id: f._id, orgId, verifyState: 'failed' }, { verifyState: 'missed', expiredAt: now })
    if (f.performedBy) void notifyMissed(orgId, f.performedBy, String(f._id), f.target || f.type, eff)
  }
}

export async function complianceExpirySweep(orgId: string, now: Date = new Date()): Promise<void> {
  await expireOccurrences(orgId, now)
  await expireStaleRework(orgId, now)
}

export async function complianceExpirySweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number }> {
  const orgs = await Organization.find().select('slug').lean()
  for (const o of orgs) await complianceExpirySweep((o as any).slug, now)
  return { orgs: orgs.length }
}
