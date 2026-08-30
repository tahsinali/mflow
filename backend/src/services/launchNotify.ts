import ProductLaunch from '../models/ProductLaunch'
import User from '../models/User'
import Organization from '../models/Organization'
import { sendResendEmail, dedupeEmails, esc, resolveRoleRecipients } from './email'
import { NPD_NOTIFY_ROLES } from './roles'
import { istDayKey } from './coverageDigest'

// Two email pipelines for the launch tracker (2026-08-30), both best-effort and both no-ops without
// RESEND_API_KEY, matching every other digest in services/.
//
//   DUE-DAY NUDGE   — on the day a task is due, if it is still not done: the owner and the NPD
//                     manager hear about it. ONCE, on that day only. Ongoing slippage is the weekly
//                     digest's job — nagging daily is how a mailbox learns to ignore this sender.
//   WEEKLY DIGEST   — Monday morning, to the NPD manager: where every launch stands, with the
//                     emphasis on what needs attention rather than on what is fine.
//
// EXTERNAL OWNERS CANNOT BE EMAILED. An item may be owned by a name with no MFlow account — 'Sigma
// Lab (ext)', 'Zara (ext)' — which is the whole point of the owner pair. Those have no address, so
// the nudge goes to the NPD manager alone, naming who is actually sitting on it. Mailing third
// parties from the mill's domain is a decision for a human, not a default.

const fmtDate = (d?: Date | null) =>
  d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'no date'

const WRAP = (body: string) =>
  `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#1b1b22">${body}</div>`

async function emailFor(orgId: string, uid: string): Promise<string[]> {
  if (!uid) return []
  const u = await User.findOne({ orgId, firebaseUid: uid, isActive: { $ne: false } })
    .select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

const ownerLabel = (i: any) => i.ownerName || (i.ownerUid ? 'assigned' : 'nobody')

export interface DueSweepResult { orgId: string; day: string; due: number; emailed: number }

/** Nudge every task falling due TODAY that is still open. Idempotent within the IST day. */
export async function sweepDueToday(orgId: string, now = new Date()): Promise<DueSweepResult> {
  const day = istDayKey(now)
  const launches = await ProductLaunch.find({ orgId, status: 'active' }).lean() as any[]
  const npd = await resolveRoleRecipients(orgId, NPD_NOTIFY_ROLES)
  const org = await Organization.findOne({ slug: orgId }).select('name').lean() as any
  const orgName = org?.name ?? 'MillStory'

  let due = 0, emailed = 0
  for (const l of launches) {
    for (const i of l.items ?? []) {
      if (i.status === 'done' || i.status === 'na') continue
      if (!i.dueDate || istDayKey(new Date(i.dueDate)) !== day) continue
      due++
      if (i.dueNotifiedOn === day) continue                       // already nudged today

      const to = dedupeEmails([...(await emailFor(orgId, i.ownerUid)), ...npd])
      // Stamp regardless of whether anyone was reachable: an unreachable item must not be retried
      // every run, and `due` above still reports it.
      await ProductLaunch.updateOne(
        { _id: l._id, orgId, 'items.key': i.key },
        { $set: { 'items.$[it].dueNotifiedOn': day } },
        { arrayFilters: [{ 'it.key': i.key }] },
      )
      if (!to.length) continue

      const subject = `Due today: ${i.title} — ${l.name}`
      const blocked = i.status === 'blocked'
        ? `<p style="color:#e13f56"><strong>Blocked:</strong> ${esc(i.blockedReason || 'no reason given')}</p>` : ''
      const link = i.link
        ? `<p><a href="${esc(i.link)}">Open the linked page</a></p>` : ''
      await sendResendEmail(to, subject, WRAP(
        `<p><strong>${esc(i.title)}</strong> is due today and is not yet done.</p>
         <p>Launch: ${esc(l.name)}<br/>Owner: ${esc(ownerLabel(i))}<br/>Stage: ${esc(i.stage)}</p>
         ${blocked}${link}
         <p style="color:#6a6b78">${esc(orgName)} · Product Launches</p>`),
        `${i.title} is due today and is not yet done.\nLaunch: ${l.name}\nOwner: ${ownerLabel(i)}`)
      emailed++
    }
  }
  return { orgId, day, due, emailed }
}

export interface WeeklyDigestResult { orgId: string; launches: number; blocked: number; overdue: number; sent: boolean }

/** Monday summary to the NPD manager. Attention first; healthy launches get one quiet line. */
export async function sendWeeklyDigest(orgId: string, now = new Date()): Promise<WeeklyDigestResult> {
  const today = istDayKey(now)
  const launches = await ProductLaunch.find({ orgId, status: 'active' }).lean() as any[]

  const rows = launches.map(l => {
    const items = (l.items ?? []).filter((i: any) => i.status !== 'na')
    const open = items.filter((i: any) => i.status !== 'done')
    const blocked = open.filter((i: any) => i.status === 'blocked')
    const overdue = open.filter((i: any) => i.dueDate && istDayKey(new Date(i.dueDate)) < today)
    return {
      l, done: items.filter((i: any) => i.status === 'done').length, total: items.length,
      blocked, overdue,
      // A blocked item that is also overdue is one problem, not two — dedup by key for display.
      attention: [...new Map([...blocked, ...overdue].map((i: any) => [i.key, i])).values()],
    }
  })
  const totalBlocked = rows.reduce((n, r) => n + r.blocked.length, 0)
  const totalOverdue = rows.reduce((n, r) => n + r.overdue.length, 0)

  const to = await resolveRoleRecipients(orgId, NPD_NOTIFY_ROLES)
  if (!to.length || !launches.length) {
    return { orgId, launches: launches.length, blocked: totalBlocked, overdue: totalOverdue, sent: false }
  }

  // Troubled launches first — the digest exists to surface those, not to rank progress.
  rows.sort((a, b) => b.attention.length - a.attention.length)

  const dayLate = (i: any) => {
    const d = Math.round((new Date(`${today}T00:00:00Z`).getTime() - new Date(istDayKey(new Date(i.dueDate)) + 'T00:00:00Z').getTime()) / 86400000)
    return d > 0 ? `${d}d late` : 'due today'
  }
  const body = rows.map(r => {
    const head = `<p style="margin:14px 0 4px"><strong>${esc(r.l.name)}</strong>
      <span style="color:#6a6b78">— ${r.done} of ${r.total} done${r.l.targetLaunchDate ? `, target ${esc(fmtDate(r.l.targetLaunchDate))}` : ''}</span></p>`
    if (!r.attention.length) return `${head}<p style="color:#1faa63;margin:0">On track.</p>`
    const lis = r.attention.map((i: any) => {
      const why = i.status === 'blocked'
        ? `blocked${i.blockedReason ? ` — ${esc(i.blockedReason)}` : ''}`
        : dayLate(i)
      return `<li>${esc(i.title)} <span style="color:#6a6b78">· ${esc(ownerLabel(i))} · ${why}</span></li>`
    }).join('')
    return `${head}<ul style="margin:0;padding-left:18px">${lis}</ul>`
  }).join('')

  const headline = totalBlocked || totalOverdue
    ? `${totalBlocked} blocked, ${totalOverdue} overdue`
    : 'all on track'
  await sendResendEmail(to, `NPD weekly — ${headline}`, WRAP(
    `<p><strong>${launches.length} active launch${launches.length === 1 ? '' : 'es'}</strong> — ${esc(headline)}.</p>${body}`),
    `${launches.length} active launches — ${headline}`)
  return { orgId, launches: launches.length, blocked: totalBlocked, overdue: totalOverdue, sent: true }
}
