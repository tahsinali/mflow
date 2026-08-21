import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import User from '../models/User'
import { istStartOfToday, personalNextDue, fansOut, assignedUidsOf, assignedRolesOf, type ComplianceType } from './compliance'
import { resolveVerifyTarget } from './complianceVerify'

export interface VerifyingRow {
  scheduleId: string
  uid: string
  who: string
  label: string
  type: ComplianceType
  dueAt: string
  status: 'overdue' | 'due_today'
}

// Occurrences NOT YET DONE, for schedules where the CALLER is the resolved verifier — "who under my
// watch hasn't done their check yet." Complements /compliance/to-verify (already-submitted, awaiting
// sign-off): a verifier's page should never be just an empty "nothing awaiting you" when in fact
// three of their people haven't even started — this is that visibility.
export async function verifyingNotDone(orgId: string, actorUid: string, actorRoles: string[], now: Date = new Date()): Promise<VerifyingRow[]> {
  const start = istStartOfToday(now)
  const endToday = new Date(start.getTime() + 24 * 3600 * 1000)
  const rows: VerifyingRow[] = []
  const label = (s: any) => (s.target && s.target !== s.title ? `${s.title} · ${s.target}` : s.title)

  const schedules = await ComplianceSchedule.find({ orgId, active: true, requiresVerify: true })
    .select('title target type frequency intervalDays nextDueAt assignedUids assignedNames assignedRoles assignedTo assignedToName verifierUids verifierNames').lean()
  const single = (schedules as any[]).filter(s => !fansOut(s))
  const fan = (schedules as any[]).filter(s => fansOut(s))

  // Resolving the ladder fallback needs each assignee's own roles.
  const usersByUid = new Map<string, { roles: string[] }>()
  const singleUids = [...new Set((single as any[]).flatMap(s => assignedUidsOf(s)))]
  if (singleUids.length) {
    const users = await User.find({ orgId, firebaseUid: { $in: singleUids } }).select('firebaseUid roles').lean()
    for (const u of users as any[]) usersByUid.set(u.firebaseUid, { roles: u.roles || [] })
  }

  const isMine = (s: any, uid: string) => {
    const target = resolveVerifyTarget(s.verifierUids ?? [], s.verifierNames ?? [], uid, usersByUid.get(uid)?.roles ?? [])
    return target.uids.length ? target.uids.includes(actorUid) : actorRoles.includes(target.role)
  }

  for (const s of single as any[]) {
    const due = new Date(s.nextDueAt)
    if (due >= endToday) continue   // only overdue or due today — "coming up" is noise for a verifier
    const uid = assignedUidsOf(s)[0]
    if (!uid || !isMine(s, uid)) continue
    rows.push({
      scheduleId: String(s._id), uid, who: (s.assignedNames?.[0] || s.assignedToName) || '—',
      label: label(s), type: s.type, dueAt: due.toISOString(), status: due < start ? 'overdue' : 'due_today',
    })
  }

  if (fan.length) {
    const fanIds = fan.map((s: any) => s._id)
    const grouped = await ComplianceLog.aggregate([
      { $match: { orgId, scheduleId: { $in: fanIds }, performedBy: { $nin: [null, ''] } } },
      { $group: { _id: { s: '$scheduleId', u: '$performedBy' }, last: { $max: '$performedAt' } } },
    ])
    const lastByPair = new Map<string, Date>()
    for (const g of grouped) lastByPair.set(`${String(g._id.s)}|${g._id.u}`, g.last)
    const wantedRoles = new Set<string>(fan.flatMap((s: any) => assignedRolesOf(s)))
    const usersByRole = new Map<string, { uid: string; name: string }[]>()
    if (wantedRoles.size) {
      const users = await User.find({ orgId, isActive: true, roles: { $in: [...wantedRoles] as any } })
        .select('firebaseUid displayName roles').lean()
      for (const u of users as any[]) {
        usersByUid.set(u.firebaseUid, { roles: u.roles || [] })
        for (const r of u.roles || []) {
          if (!wantedRoles.has(r)) continue
          if (!usersByRole.has(r)) usersByRole.set(r, [])
          usersByRole.get(r)!.push({ uid: u.firebaseUid, name: u.displayName || u.firebaseUid })
        }
      }
    }
    for (const s of fan as any[]) {
      const people = new Map<string, string>()
      const uids = assignedUidsOf(s), names = (s.assignedNames as string[]) || []
      uids.forEach((u, i) => { if (u) people.set(u, names[i] || s.assignedToName || u) })
      for (const r of assignedRolesOf(s)) for (const m of usersByRole.get(r) || []) if (!people.has(m.uid)) people.set(m.uid, m.name)
      for (const [uid, name] of people) {
        const due = personalNextDue(s, lastByPair.get(`${String(s._id)}|${uid}`))
        if (due >= endToday || !isMine(s, uid)) continue
        rows.push({ scheduleId: String(s._id), uid, who: name, label: label(s), type: s.type, dueAt: due.toISOString(), status: due < start ? 'overdue' : 'due_today' })
      }
    }
  }

  rows.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime())
  return rows
}
