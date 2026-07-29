import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import User from '../models/User'
import { emitFlag } from './flags'
import {
  istStartOfToday, personalNextDue, fansOut, assignedUidsOf, assignedRolesOf,
  type ComplianceType,
} from './compliance'

export interface ComplianceSweepResult {
  orgId: string
  day: string
  overdue: number
  byType: Record<ComplianceType, number>
  unverified: number
  repeatFails: number
  flagged: boolean
}

// One open flag per (orgId, type, key) — NOT per day. `day` is carried as payload data (the most
// recent sweep that saw the problem) but must never be part of the match: a condition that persists
// across nights has to keep updating the SAME flag, or a chronically-missed schedule spawns a fresh
// alarm every single night forever. `firstSeenDay` is preserved across updates so the board can show
// how long a condition has been open, without that becoming a second dedup axis.
//
// The lookup is deliberately NOT status-filtered: we need to know about a RESOLVED match too, to tell
// "still open" (keep updating in place) apart from "reopened after being cleared" (mint a fresh flag).
// Only an `open` match gets updated in place — that's the case the nightly-duplication fix depends on.
// A resolved (or acknowledged) match means the condition recurred after being fixed: that must read as
// a brand-new alarm (new `_id`, fresh `createdAt`), not a silent revival of the old one, or the board's
// per-tab "seen" tracking (keyed by `_id`) and age/sort (keyed by `createdAt`) both hide the recurrence.
// The old document is left untouched — still resolved, never flipped back — so its history stays honest.
async function upsertFlag(opts: {
  orgId: string; type: string; key: string; day: string
  severity: 'info' | 'warning' | 'critical'; message: string; payload: Record<string, unknown>
}) {
  const existing = await SystemFlag.findOne({
    orgId: opts.orgId, type: opts.type, 'payload.key': opts.key,
  })
  // 'acknowledged' updates in place too, same as 'open' — a manager acknowledging a still-live
  // condition is not the same as it being fixed. Treating only 'open' as "still the same spell" meant
  // acknowledging did nothing: the very next sweep found the ack'd doc didn't match `status: 'open'`,
  // read it as "resolved/recurrence", and minted a brand-new flag right on top of the one just ack'd.
  if (existing && (existing.get('status') === 'open' || existing.get('status') === 'acknowledged')) {
    const firstSeenDay = (existing.get('payload') as any)?.firstSeenDay ?? (existing.get('payload') as any)?.day ?? opts.day
    const payload = { ...opts.payload, key: opts.key, day: opts.day, firstSeenDay }
    existing.set({ message: opts.message, severity: opts.severity, status: existing.get('status'), payload })
    await existing.save()
    return
  }
  // No existing flag, or the existing one is resolved (recurrence) — either way this is
  // a fresh occurrence, so firstSeenDay starts over at today rather than inheriting the prior spell.
  const payload = { ...opts.payload, key: opts.key, day: opts.day, firstSeenDay: opts.day }
  await emitFlag({
    orgId: opts.orgId, type: opts.type, source: 'compliance', severity: opts.severity,
    audience: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'],
    message: opts.message, payload,
  })
}

// Types this sweep owns end-to-end: it is the only writer, so it is safe (and necessary) for it to
// resolve them too. Scoped tightly in resolveClearedFlags below — orgId + source + this list only.
const SWEEP_FLAG_TYPES = ['compliance_fail', 'compliance_unverified', 'compliance_repeat_fail'] as const

// Close the loop the old consolidated-count version had: a flag closes when the condition clears.
// liveKeys is this run's set of still-live payload.keys per type; anything OPEN under this sweep's
// types whose key isn't in that set got fixed since the last run, so resolve it. One updateMany per
// type (not per flag) — this runs nightly across every org and must stay cheap.
//
// `payload.key: { $exists: true }` is load-bearing, not decorative: routes/compliance.ts also emits
// `compliance_fail` directly (immediate alarm on a failed verify / stop-work), and those flags carry
// `logId`/`performedBy` but no `payload.key`. Without the $exists guard, a flag missing that field
// reads as "not in this run's live set" and this pass would wrongly auto-resolve a live quality
// alarm that has nothing to do with the nightly sweep. Only flags upsertFlag itself created ever
// carry payload.key, so this scopes the resolve to exactly this sweep's own writes.
async function resolveClearedFlags(orgId: string, liveKeys: Record<string, Set<string>>, now: Date): Promise<void> {
  for (const type of SWEEP_FLAG_TYPES) {
    const keys = [...(liveKeys[type] ?? [])]
    // 'acknowledged' included alongside 'open': an acknowledged flag whose underlying condition then
    // clears must still resolve — acknowledging means "I've seen it", not "never tell me when it's
    // actually fixed". Previously only 'open' matched, so an acknowledged alarm sat forever even after
    // the worker fixed it.
    await SystemFlag.updateMany(
      { orgId, source: 'compliance', type, status: { $in: ['open', 'acknowledged'] }, 'payload.key': { $exists: true, $nin: keys } },
      { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } },
    )
  }
}

// Daily compliance check for one org: named per-person alarms for skipped scheduled work, plus two
// signals the verification flow creates — a sign-off left sitting unactioned, and work that has
// failed verification twice (a training/equipment problem, not just "redo it"). Replaces the old
// consolidated "N activities overdue" count — a count is not actionable, a name is.
export async function complianceOverdueSweep(orgId: string, now = new Date()): Promise<ComplianceSweepResult> {
  const start = istStartOfToday(now)
  const day = new Date(start.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

  const byType: Record<ComplianceType, number> = { maintenance: 0, hygiene: 0, pest: 0, general: 0 }
  const overdueItems: { scheduleId: string; uid: string; who: string; title: string; type: ComplianceType; dueLabel: string }[] = []

  // Whether a schedule fans out depends on array lengths, which Mongo can't filter on cheaply — and
  // compliance schedules number in the dozens, so partition in memory rather than contorting the
  // query. Both shapes still have to be counted, just by different rules.
  const all = await ComplianceSchedule.find({ orgId, active: true })
    .select('type title assignedTo assignedToName assignedUids assignedNames assignedRoles nextDueAt').lean()
  const roleScheds = (all as any[]).filter(s => fansOut(s))
  const indiv = (all as any[]).filter(s => !fansOut(s))

  // Single-owner schedules: one shared due date, overdue when it's in the past. One NAMED alarm.
  for (const d of indiv as any[]) {
    if (new Date(d.nextDueAt) >= start) continue
    byType[d.type as ComplianceType]++
    overdueItems.push({
      scheduleId: String(d._id), uid: assignedUidsOf(d)[0] || 'unassigned',
      who: (d.assignedNames?.[0] || d.assignedToName) || 'Nobody (unassigned)', title: d.title,
      type: d.type, dueLabel: new Date(d.nextDueAt).toISOString().slice(0, 10),
    })
  }

  // Fan-out schedules: overdue is per-person — a NAMED alarm for every assignee (named directly or
  // via a role) whose OWN next-due (from their last completion, else the shared anchor) is past.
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
      const namedUids = assignedUidsOf(s)
      const namedNames: string[] = s.assignedNames?.length ? s.assignedNames : (s.assignedToName ? [s.assignedToName] : [])
      const fanRoles = assignedRolesOf(s)
      // Distinct assignees: people named directly plus everyone holding a fanned-out role. A person
      // named directly who ALSO holds a fanned role owes one completion, not two — the Map dedupes,
      // and the name from the schedule wins over the user record. uid → display name.
      const owed = new Map<string, string>()
      namedUids.forEach((uid, i) => owed.set(uid, namedNames[i] || uid))
      for (const u of users as any[]) {
        if (!u.firebaseUid) continue
        if (fanRoles.some(r => (u.roles ?? []).includes(r)) && !owed.has(u.firebaseUid)) {
          owed.set(u.firebaseUid, u.displayName || u.firebaseUid)
        }
      }
      for (const [uid, who] of owed) {
        const due = personalNextDue(s, lastByPair.get(`${s._id}|${uid}`))
        if (due < start) {
          byType[s.type as ComplianceType]++
          overdueItems.push({
            scheduleId: String(s._id), uid, who, title: s.title,
            type: s.type, dueLabel: due.toISOString().slice(0, 10),
          })
        }
      }
    }
  }

  const overdue = byType.maintenance + byType.hygiene + byType.pest + byType.general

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
  // equipment problem, and a different conversation from "redo it". A failed log is never mutated —
  // it stays `verifyState: 'failed'` forever, even once redone and passed — so a $lookup for a
  // successor (the same "no rework points at me" rule myReworkItems/attentionRows use) is the only
  // way to know it's been actioned. Without it this alarm never resolves: the fixed log's key stays
  // in `liveKeys` permanently, resolveClearedFlags can never close it, and a manager who manually
  // resolves it just gets a fresh `critical` flag minted right back the next night.
  const repeats = await ComplianceLog.aggregate([
    { $match: { orgId, verifyState: 'failed', attempt: { $gte: 2 } } },
    { $lookup: { from: 'compliancelogs', localField: '_id', foreignField: 'reworkOfLogId', as: 'successor' } },
    { $match: { successor: { $size: 0 } } },
    { $project: { target: 1, type: 1, performedByName: 1, attempt: 1, failReason: 1 } },
  ])
  for (const l of repeats as any[]) {
    await upsertFlag({
      orgId, type: 'compliance_repeat_fail', key: String(l._id), day, severity: 'critical',
      message: `"${l.target || l.type}" has failed ${l.attempt} times — ${l.performedByName || 'the worker'} may need support. Last reason: ${l.failReason}`,
      payload: { logId: String(l._id), attempt: l.attempt },
    })
  }

  // ── 4. Resolve what's been fixed. Without this, per-item flags only ever accumulate — a worker
  // fixing the problem the next morning stops NEW flags but leaves every already-raised one open
  // forever, which defeats "one condition, one alarm" just as badly as the old day-keyed duplication.
  await resolveClearedFlags(orgId, {
    compliance_fail: new Set(overdueItems.map(i => `${i.scheduleId}|${i.uid}`)),
    compliance_unverified: new Set((stale as any[]).map(l => String(l._id))),
    compliance_repeat_fail: new Set((repeats as any[]).map(l => String(l._id))),
  }, now)

  return { orgId, day, overdue, byType, unverified: stale.length, repeatFails: repeats.length, flagged: overdue > 0 }
}

// Cron entry point: sweep every org.
export async function complianceOverdueSweepAllOrgs(now = new Date()): Promise<ComplianceSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: ComplianceSweepResult[] = []
  for (const o of orgs) out.push(await complianceOverdueSweep((o as any).slug, now))
  return out
}
