import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import User from '../models/User'
import { emitFlag } from './flags'
import { istStartOfToday, personalNextDue, type ComplianceType } from './compliance'

export interface ComplianceSweepResult {
  orgId: string
  day: string
  overdue: number
  byType: Record<ComplianceType, number>
  unverified: number
  repeatFails: number
  flagged: boolean
}

// One open flag per (type, key) per IST day. Re-running the sweep updates the existing flag rather
// than stacking duplicates — the cron runs nightly and may be re-run by hand during an incident.
async function upsertFlag(opts: {
  orgId: string; type: string; key: string; day: string
  severity: 'info' | 'warning' | 'critical'; message: string; payload: Record<string, unknown>
}) {
  const existing = await SystemFlag.findOne({
    orgId: opts.orgId, type: opts.type, 'payload.key': opts.key, 'payload.day': opts.day,
  })
  const payload = { ...opts.payload, key: opts.key, day: opts.day }
  if (existing) {
    existing.set({ message: opts.message, severity: opts.severity, status: 'open', payload })
    await existing.save()
    return
  }
  await emitFlag({
    orgId: opts.orgId, type: opts.type, source: 'compliance', severity: opts.severity,
    audience: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'],
    message: opts.message, payload,
  })
}

// Daily compliance check for one org: named per-person alarms for skipped scheduled work, plus two
// signals the verification flow creates — a sign-off left sitting unactioned, and work that has
// failed verification twice (a training/equipment problem, not just "redo it"). Replaces the old
// consolidated "N activities overdue" count — a count is not actionable, a name is.
export async function complianceOverdueSweep(orgId: string, now = new Date()): Promise<ComplianceSweepResult> {
  const start = istStartOfToday(now)
  const day = new Date(start.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

  const byType: Record<ComplianceType, number> = { maintenance: 0, hygiene: 0, pest: 0 }
  const overdueItems: { scheduleId: string; uid: string; who: string; title: string; type: ComplianceType; dueLabel: string }[] = []

  // Individually-assigned schedules: one shared due date, overdue when it's in the past.
  const indivOverdue = await ComplianceSchedule.find({
    orgId, active: true, assignedRole: { $in: [null, ''] }, nextDueAt: { $lt: start },
  }).select('type title assignedTo assignedToName nextDueAt').lean()
  for (const d of indivOverdue as any[]) {
    byType[d.type as ComplianceType]++
    overdueItems.push({
      scheduleId: String(d._id), uid: d.assignedTo || 'unassigned',
      who: d.assignedToName || 'Nobody (unassigned)', title: d.title,
      type: d.type, dueLabel: new Date(d.nextDueAt).toISOString().slice(0, 10),
    })
  }

  // Role schedules: overdue is per-person — count each worker in the role whose OWN next-due (from
  // their last completion, else the shared anchor) is in the past.
  const roleScheds = await ComplianceSchedule.find({
    orgId, active: true, assignedRole: { $nin: [null, ''] },
  }).lean()
  if (roleScheds.length) {
    const schedIds = roleScheds.map((s: any) => s._id)
    const grouped = await ComplianceLog.aggregate([
      { $match: { orgId, scheduleId: { $in: schedIds } } },
      { $group: { _id: { s: '$scheduleId', u: '$performedBy' }, last: { $max: '$performedAt' } } },
    ])
    const lastByPair = new Map<string, Date>()
    for (const g of grouped) lastByPair.set(`${g._id.s}|${g._id.u}`, g.last)

    const users = await User.find({ orgId, isActive: { $ne: false } }).select('firebaseUid displayName roles').lean()
    for (const s of roleScheds as any[]) {
      for (const u of users as any[]) {
        if (!u.firebaseUid || !(u.roles ?? []).includes(s.assignedRole)) continue
        const due = personalNextDue(s, lastByPair.get(`${s._id}|${u.firebaseUid}`))
        if (due < start) {
          byType[s.type as ComplianceType]++
          overdueItems.push({
            scheduleId: String(s._id), uid: u.firebaseUid,
            who: u.displayName || u.firebaseUid, title: s.title,
            type: s.type, dueLabel: due.toISOString().slice(0, 10),
          })
        }
      }
    }
  }

  const overdue = byType.maintenance + byType.hygiene + byType.pest

  // ── 1. Skipped work: one NAMED alarm per person+schedule. This replaces the old consolidated
  // "N activities overdue" warning. A count is not actionable; "Sweep Packer skipped the sifter
  // clean" is. Retention-exempt (compliance_fail), so it stays open until a human clears it.
  for (const item of overdueItems) {
    await upsertFlag({
      orgId, type: 'compliance_fail', key: `${item.scheduleId}|${item.uid}`, day,
      severity: 'warning',
      message: `${item.who} did not do "${item.title}" (due ${item.dueLabel}).`,
      payload: { scheduleId: item.scheduleId, uid: item.uid, complianceType: item.type, reason: 'not_done' },
    })
  }

  // ── 2. Sign-off that nobody actioned. A verification left sitting is exactly the silent failure
  // this whole flow exists to prevent, so it gets its own alarm after a full day.
  const staleCutoff = new Date(now.getTime() - 24 * 3600 * 1000)
  const stale = await ComplianceLog.find({
    orgId, verifyState: 'awaiting', performedAt: { $lt: staleCutoff },
  }).select('target type performedByName verifyRole performedAt').lean()
  for (const l of stale as any[]) {
    await upsertFlag({
      orgId, type: 'compliance_unverified', key: String(l._id), day, severity: 'warning',
      message: `"${l.target || l.type}" recorded by ${l.performedByName || 'a worker'} is still waiting on the ${l.verifyRole?.replace('_', ' ') || 'verifier'}.`,
      payload: { logId: String(l._id), verifyRole: l.verifyRole },
    })
  }

  // ── 3. Repeat failure. One fail is normal; the same work failing twice is a training or
  // equipment problem, and a different conversation from "redo it".
  const repeats = await ComplianceLog.find({
    orgId, verifyState: 'failed', attempt: { $gte: 2 },
  }).select('target type performedByName attempt failReason').lean()
  for (const l of repeats as any[]) {
    await upsertFlag({
      orgId, type: 'compliance_repeat_fail', key: String(l._id), day, severity: 'critical',
      message: `"${l.target || l.type}" has failed ${l.attempt} times — ${l.performedByName || 'the worker'} may need support. Last reason: ${l.failReason}`,
      payload: { logId: String(l._id), attempt: l.attempt },
    })
  }

  return { orgId, day, overdue, byType, unverified: stale.length, repeatFails: repeats.length, flagged: overdue > 0 }
}

// Cron entry point: sweep every org.
export async function complianceOverdueSweepAllOrgs(now = new Date()): Promise<ComplianceSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: ComplianceSweepResult[] = []
  for (const o of orgs) out.push(await complianceOverdueSweep((o as any).slug, now))
  return out
}
