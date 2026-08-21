import ComplianceSchedule from '../models/ComplianceSchedule'
import ComplianceLog from '../models/ComplianceLog'
import Incident from '../models/Incident'
import Organization from '../models/Organization'
import User from '../models/User'
import { sendResendEmail, resolveRoleRecipients, esc } from './email'
import { overdueDetail, attentionRows } from './complianceDashboard'
import { myReworkItems } from './complianceVerify'
import {
  istStartOfToday, personalNextDue, fansOut, assignedUidsOf, assignedRolesOf, type ComplianceType,
} from './compliance'

// Replaces the old single-purpose complianceDigest with two daily emails sharing one send pass:
//   1. the MANAGER digest — one email, "Today" (what happened) + "Pending" (the open backlog)
//   2. "My Pending Tasks" — personal, one per person who actually has something outstanding
// Both fire from the same claimed cron slot (routes/compliance.ts POST /sweep), so a double cron
// fire can't double-send either. Silent-when-empty everywhere — a clean day/person sends nothing.

const MANAGER_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const APP_URL = () => `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/compliance/dashboard`
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const MAX_ROWS = 15

const istDayKey = (d: Date): string => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)

// Claim the org's digest slot for today, atomically, regardless of content — idempotency against a
// cron firing twice, not a "do we have anything to say" gate (each email below decides that itself).
export async function claimUpkeepDigestDay(orgId: string, today: string): Promise<boolean> {
  const claimed = await Organization.findOneAndUpdate(
    { slug: orgId, 'settings.lastUpkeepDigestOn': { $ne: today } },
    { $set: { 'settings.lastUpkeepDigestOn': today } },
  ).lean()
  return Boolean(claimed)
}

interface RowLite { label: string; who: string; note?: string }

// ── "Today" — what happened, IST-today only ────────────────────────────────────────
async function todayRoundup(orgId: string, now: Date): Promise<{ done: RowLite[]; sentBack: RowLite[]; notDone: RowLite[] }> {
  const start = istStartOfToday(now)
  const end = new Date(start.getTime() + 24 * 3600 * 1000)

  const [doneLogs, sentBackLogs, doneIncidents, sentBackIncidents] = await Promise.all([
    ComplianceLog.find({ orgId, performedAt: { $gte: start, $lt: end }, verifyState: { $in: ['passed', 'not_required'] } })
      .select('target type performedByName').limit(200).lean(),
    ComplianceLog.find({ orgId, verifyState: { $in: ['failed', 'missed'] }, $or: [{ verifiedAt: { $gte: start, $lt: end } }, { expiredAt: { $gte: start, $lt: end } }] })
      .select('target type performedByName failReason verifyState').limit(200).lean(),
    Incident.find({ orgId, status: 'approved', reviewedAt: { $gte: start, $lt: end } }).select('location type reviewedByName').limit(200).lean(),
    Incident.find({ orgId, status: 'rework', reviewedAt: { $gte: start, $lt: end } }).select('location type reviewReason').limit(200).lean(),
  ])

  const done: RowLite[] = [
    ...(doneLogs as any[]).map(l => ({ label: l.target || l.type, who: l.performedByName || '—' })),
    ...(doneIncidents as any[]).map(i => ({ label: i.location || i.type, who: 'incident' })),
  ]
  const sentBack: RowLite[] = [
    ...(sentBackLogs as any[]).map(l => ({
      label: l.target || l.type, who: l.performedByName || '—',
      note: l.verifyState === 'missed' ? 'expired' : (l.failReason || ''),
    })),
    ...(sentBackIncidents as any[]).map(i => ({ label: i.location || i.type, who: 'incident', note: i.reviewReason || '' })),
  ]

  // Not-done-today: compliance occurrences DUE today with no log yet as of `now`. No incident
  // equivalent — incidents have no "due today", so an old open one is backlog (the Pending
  // section), not a failure of today.
  const notDone: RowLite[] = []
  const schedules = await ComplianceSchedule.find({ orgId, active: true })
    .select('title target type assignedUids assignedNames assignedRoles assignedTo assignedToName frequency intervalDays nextDueAt').lean()
  const single = (schedules as any[]).filter(s => !fansOut(s))
  const fan = (schedules as any[]).filter(s => fansOut(s))
  const label = (s: any) => (s.target && s.target !== s.title ? `${s.title} · ${s.target}` : s.title)

  for (const s of single) {
    const due = new Date(s.nextDueAt)
    if (due < start || due >= end) continue
    const uid = assignedUidsOf(s)[0]
    if (uid && await ComplianceLog.exists({ orgId, scheduleId: s._id, performedBy: uid, performedAt: { $gte: start } })) continue
    notDone.push({ label: label(s), who: (s.assignedNames?.[0] || s.assignedToName) || '—' })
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
      const users = await User.find({ orgId, isActive: true, roles: { $in: [...wantedRoles] as any } }).select('firebaseUid displayName roles').lean()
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
        if (due < start || due >= end) continue
        if (lastByPair.get(`${String(s._id)}|${uid}`) && new Date(lastByPair.get(`${String(s._id)}|${uid}`)!) >= start) continue
        notDone.push({ label: label(s), who: name })
      }
    }
  }

  return { done, sentBack, notDone: notDone.slice(0, 100) }
}

// ── "Pending" — unbounded backlog ───────────────────────────────────────────────────
async function pendingBacklog(orgId: string, now: Date) {
  const [overdue, attention, incidents] = await Promise.all([
    overdueDetail(orgId, now),
    attentionRows(orgId, now),
    Incident.find({ orgId, status: { $in: ['reported', 'assigned', 'awaiting_review', 'rework'] } })
      .select('location type status').limit(50).lean(),
  ])
  const failed = attention.filter(r => r.state === 'failed' || r.state === 'repeat_fail')
  const staleAwaiting = attention.filter(r => r.state === 'awaiting' && r.ageHours >= 24)
  return { overdue, failed, staleAwaiting, incidents: incidents as any[] }
}

function hasManagerContent(t: Awaited<ReturnType<typeof todayRoundup>>, p: Awaited<ReturnType<typeof pendingBacklog>>): boolean {
  return t.done.length + t.sentBack.length + t.notDone.length > 0
    || p.overdue.length + p.failed.length + p.staleAwaiting.length + p.incidents.length > 0
}

function managerDigestContent(orgName: string, today: Awaited<ReturnType<typeof todayRoundup>>, pending: Awaited<ReturnType<typeof pendingBacklog>>, appUrl: string) {
  const subject = `Upkeep — ${today.notDone.length} not done, ${pending.overdue.length + pending.failed.length} pending · ${orgName}`
  const cell = (s: string, style = '') => `<td style="padding:4px 8px;${style}">${s}</td>`
  const table = (title: string, colour: string, rows: string[]) => rows.length
    ? `<p style="font-size:13px;margin:16px 0 4px;color:${colour}"><b>${title}</b></p>`
      + `<table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee"><tbody>${rows.slice(0, MAX_ROWS).join('')}</tbody></table>`
      + (rows.length > MAX_ROWS ? `<p style="font-size:12px;color:#888;margin:2px 0">…and ${rows.length - MAX_ROWS} more</p>` : '')
    : ''
  const rowLite = (r: RowLite) => `<tr>${cell(`<b>${esc(r.label)}</b>${r.note ? ` — ${esc(r.note)}` : ''}`)}${cell(esc(r.who), 'color:#666')}</tr>`

  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:640px;color:#111">
      <p style="font-size:15px">Upkeep summary for <b>${esc(orgName)}</b>.</p>
      <h3 style="font-size:14px;margin:16px 0 4px">Today</h3>
      ${table('Done', '#16a34a', today.done.map(rowLite))}
      ${table('Sent back / expired', '#b91c1c', today.sentBack.map(rowLite))}
      ${table('Not done', '#b45309', today.notDone.map(rowLite))}
      <h3 style="font-size:14px;margin:20px 0 4px">Pending</h3>
      ${table('Overdue', '#b91c1c', pending.overdue.map(r => rowLite({ label: r.label, who: r.who, note: `${r.overdueDays}d overdue` })))}
      ${table('Failed — needs rework', '#b91c1c', pending.failed.map(r => rowLite({ label: r.label, who: r.who, note: r.reason })))}
      ${table('Awaiting sign-off > 24h', '#b45309', pending.staleAwaiting.map(r => rowLite({ label: r.label, who: r.who })))}
      ${table('Open incidents', '#0369a1', pending.incidents.map((i: any) => rowLite({ label: i.location || i.type, who: i.status })))}
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open the Upkeep dashboard →</a></p>
    </div>`
  const text = `Upkeep summary for ${orgName}.\n\nToday: ${today.done.length} done, ${today.sentBack.length} sent back, ${today.notDone.length} not done.\n`
    + `Pending: ${pending.overdue.length} overdue, ${pending.failed.length} failed, ${pending.staleAwaiting.length} stale, ${pending.incidents.length} open incidents.\n\n${appUrl}`
  return { subject, html, text }
}

export async function managerDigestSweep(orgId: string, now: Date): Promise<{ sent: boolean }> {
  const [today, pending] = await Promise.all([todayRoundup(orgId, now), pendingBacklog(orgId, now)])
  if (!hasManagerContent(today, pending)) return { sent: false }
  const [org, recipients] = await Promise.all([
    Organization.findOne({ slug: orgId }).select('name').lean() as any,
    resolveRoleRecipients(orgId, MANAGER_ROLES),
  ])
  if (!recipients.length) return { sent: false }
  const { subject, html, text } = managerDigestContent(org?.name ?? orgId, today, pending, APP_URL())
  return { sent: await sendResendEmail(recipients, subject, html, text) }
}

// ── "My Pending Tasks" — personal, per person ───────────────────────────────────────
export async function myAssigneeItems(orgId: string, uid: string, roles: string[], now: Date): Promise<RowLite[]> {
  const start = istStartOfToday(now)
  const mineSched = await ComplianceSchedule.find({
    orgId, active: true,
    $or: [{ assignedTo: uid }, { assignedUids: uid }, ...(roles.length ? [{ assignedRole: { $in: roles } }, { assignedRoles: { $in: roles } }] : [])],
  }).select('title target nextDueAt frequency intervalDays assignedUids assignedRoles assignedTo assignedRole').lean()
  const overdue: RowLite[] = []
  const roleIds = (mineSched as any[]).filter(s => fansOut(s)).map(s => s._id)
  const lastBySchedule = new Map<string, Date>()
  if (roleIds.length) {
    const grouped = await ComplianceLog.aggregate([
      { $match: { orgId, performedBy: uid, scheduleId: { $in: roleIds } } },
      { $group: { _id: '$scheduleId', last: { $max: '$performedAt' } } },
    ])
    for (const g of grouped) lastBySchedule.set(String(g._id), g.last)
  }
  for (const s of mineSched as any[]) {
    const due = fansOut(s) ? personalNextDue(s, lastBySchedule.get(String(s._id))) : new Date(s.nextDueAt)
    if (due < start) overdue.push({ label: s.target && s.target !== s.title ? `${s.title} · ${s.target}` : s.title, who: 'you' })
  }
  const rework = await myReworkItems(orgId, uid)
  const reworkRows = rework.map((r: any) => ({ label: r.target || r.type, who: 'redo' }))
  return [...overdue, ...reworkRows]
}

export async function myVerifierItems(orgId: string, uid: string, roles: string[]): Promise<RowLite[]> {
  const or: any[] = [{ verifyUids: uid }]
  if (roles.length) or.push({ verifyRole: { $in: roles } })
  const [toVerify, toReview] = await Promise.all([
    ComplianceLog.find({ orgId, verifyState: 'awaiting', $or: or }).select('target type').limit(100).lean(),
    Incident.find({
      orgId, status: 'awaiting_review', 'actions.by': { $ne: uid },
      $or: [{ reviewUids: uid }, ...(roles.length ? [{ reviewRole: { $in: roles } }] : [])],
    }).select('location type').limit(100).lean(),
  ])
  return [
    ...(toVerify as any[]).map(l => ({ label: l.target || l.type, who: 'to verify' })),
    ...(toReview as any[]).map(i => ({ label: i.location || i.type, who: 'to review' })),
  ]
}

function myPendingContent(name: string, assignee: RowLite[], verifier: RowLite[], appUrl: string) {
  const subject = `Your pending upkeep — ${assignee.length + verifier.length} item${assignee.length + verifier.length === 1 ? '' : 's'}`
  const cell = (s: string) => `<td style="padding:4px 8px">${s}</td>`
  const section = (title: string, rows: RowLite[]) => rows.length
    ? `<p style="font-size:13px;margin:16px 0 4px"><b>${title}</b></p>`
      + `<table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee"><tbody>${
        rows.map(r => `<tr>${cell(esc(r.label))}</tr>`).join('')}</tbody></table>` : ''
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;color:#111">
      <p style="font-size:15px">Hi ${esc(name)} — here's what's on your plate.</p>
      ${section('You owe', assignee)}
      ${section('Waiting on your sign-off', verifier)}
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open in MFlow →</a></p>
    </div>`
  const text = `Hi ${name} — here's what's on your plate.\n\nYou owe:\n${assignee.map(r => `- ${r.label}`).join('\n')}\n\nWaiting on your sign-off:\n${verifier.map(r => `- ${r.label}`).join('\n')}\n\n${appUrl}`
  return { subject, html, text }
}

export async function myPendingTasksSweep(orgId: string, now: Date): Promise<{ emailsSent: number }> {
  const users = await User.find({ orgId, isActive: { $ne: false } }).select('firebaseUid displayName roles email notifyEmail').lean()
  let emailsSent = 0
  for (const u of users as any[]) {
    const roles = u.roles ?? []
    const [assignee, verifier] = await Promise.all([
      myAssigneeItems(orgId, u.firebaseUid, roles, now),
      myVerifierItems(orgId, u.firebaseUid, roles),
    ])
    if (!assignee.length && !verifier.length) continue
    const to = [u.notifyEmail || u.email].filter(Boolean)
    if (!to.length) continue
    const { subject, html, text } = myPendingContent(u.displayName || 'there', assignee, verifier, `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/compliance/mine`)
    if (await sendResendEmail(to, subject, html, text)) emailsSent++
  }
  return { emailsSent }
}

// ── cron entry point ─────────────────────────────────────────────────────────────────
export async function upkeepDigestSweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; managerEmailsSent: number; personalEmailsSent: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let managerEmailsSent = 0, personalEmailsSent = 0
  for (const o of orgs) {
    const orgId = (o as any).slug
    if (!(await claimUpkeepDigestDay(orgId, istDayKey(now)))) continue
    const mgr = await managerDigestSweep(orgId, now).catch(err => { console.error('[upkeep digest] manager', err); return { sent: false } })
    if (mgr.sent) managerEmailsSent++
    const personal = await myPendingTasksSweep(orgId, now).catch(err => { console.error('[upkeep digest] personal', err); return { emailsSent: 0 } })
    personalEmailsSent += personal.emailsSent
  }
  return { orgs: orgs.length, managerEmailsSent, personalEmailsSent }
}

export type { ComplianceType }
