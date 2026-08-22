import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import User from '../models/User'
import { istStartOfToday, personalNextDue, fansOut, assignedUidsOf, assignedRolesOf, type ComplianceType } from './compliance'

// The task register behind the dashboard's date-window list: "what's due/what happened", not just
// aggregate tiles. Combines two views over the same schedules — (A) what was actually RECORDED in
// the window (an honest outcome: done/sent back/missed/awaiting), and (B) occurrences currently due
// in the window with no completion yet — overdue if the due date is before today, due_today if it's
// today (NOT "overdue" — the day isn't over), upcoming if it's still ahead.
export type TaskStatus = 'done' | 'sent_back' | 'missed' | 'awaiting_verify' | 'overdue' | 'due_today' | 'upcoming'

export interface TaskRow {
  scheduleId?: string
  logId?: string
  label: string
  type: ComplianceType
  who: string
  dueAt: string
  status: TaskStatus
  note?: string
}

const STATUS_BY_VERIFY: Record<string, TaskStatus> = {
  passed: 'done', not_required: 'done', failed: 'sent_back', missed: 'missed', awaiting: 'awaiting_verify',
}

const ROW_CAP = 500

export async function complianceTaskList(orgId: string, from: Date, to: Date, now: Date = new Date()): Promise<TaskRow[]> {
  const rows: TaskRow[] = []
  const start = istStartOfToday(now)
  const endToday = new Date(start.getTime() + 24 * 3600 * 1000)
  const notYetDoneStatus = (due: Date): TaskStatus => (due < start ? 'overdue' : due < endToday ? 'due_today' : 'upcoming')

  // (A) Recorded activity — what actually happened, keyed by when it was performed. Auto-expired
  // ('missed') entries are deliberately excluded here — Tahsin's explicit call: a backlog catch-up
  // can stamp dozens of them with today's performedAt (see services/complianceExpiry.ts), which
  // would flood "Today"/"Last 7 days" with old misses that have nothing to do with today. They're
  // still a real, permanent audit record — just not on this page. Surfaced instead via notifications
  // (services/upkeepNotify.ts notifyMissed) and the daily digest, not the dashboard task list.
  const logs = await ComplianceLog.find({ orgId, performedAt: { $gte: from, $lt: to }, verifyState: { $ne: 'missed' } })
    .select('type target performedByName performedAt verifyState scheduleId failReason').limit(ROW_CAP).lean()
  for (const l of logs as any[]) {
    rows.push({
      scheduleId: l.scheduleId ? String(l.scheduleId) : undefined,
      logId: String(l._id),
      label: l.target || l.type, type: l.type, who: l.performedByName || '—',
      dueAt: new Date(l.performedAt).toISOString(),
      status: STATUS_BY_VERIFY[l.verifyState ?? 'not_required'] ?? 'done',
      note: l.failReason || undefined,
    })
  }

  // (B) Not yet completed — occurrences whose due date falls in the window, no log recorded.
  const schedules = await ComplianceSchedule.find({ orgId, active: true })
    .select('title target type frequency intervalDays nextDueAt assignedUids assignedNames assignedRoles assignedTo assignedToName').lean()
  const label = (s: any) => (s.target && s.target !== s.title ? `${s.title} · ${s.target}` : s.title)
  const single = (schedules as any[]).filter(s => !fansOut(s))
  const fan = (schedules as any[]).filter(s => fansOut(s))

  for (const s of single) {
    const due = new Date(s.nextDueAt)
    if (due < from || due >= to) continue
    rows.push({
      scheduleId: String(s._id), label: label(s), type: s.type,
      who: (s.assignedNames?.[0] || s.assignedToName) || '—',
      dueAt: due.toISOString(), status: notYetDoneStatus(due),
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
      for (const u of users as any[]) for (const r of u.roles || []) {
        if (!wantedRoles.has(r)) continue
        if (!usersByRole.has(r)) usersByRole.set(r, [])
        usersByRole.get(r)!.push({ uid: u.firebaseUid, name: u.displayName || u.firebaseUid })
      }
    }
    for (const s of fan as any[]) {
      const people = new Map<string, string>()
      const uids = assignedUidsOf(s), names = (s.assignedNames as string[]) || []
      uids.forEach((u, i) => { if (u) people.set(u, names[i] || s.assignedToName || u) })
      for (const r of assignedRolesOf(s)) for (const m of usersByRole.get(r) || []) if (!people.has(m.uid)) people.set(m.uid, m.name)
      for (const [uid, name] of people) {
        const due = personalNextDue(s, lastByPair.get(`${String(s._id)}|${uid}`))
        if (due < from || due >= to) continue
        rows.push({ scheduleId: String(s._id), label: label(s), type: s.type, who: name, dueAt: due.toISOString(), status: notYetDoneStatus(due) })
      }
    }
  }

  rows.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime())
  return rows.slice(0, ROW_CAP)
}
