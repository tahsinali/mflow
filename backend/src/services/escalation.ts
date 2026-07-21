import { esc } from './email'
import { emailsForRoles, emailsForUids } from './roleRecipients'

// Shared reminder + escalation primitive (spec: docs/superpowers/specs/2026-07-21-receipt-upload-reminders.md).
//
// A "reminder item" is any overdue human action — receive a PO, upload a GRN, inspect a lot. This module
// owns only the ESCALATION MECHANISM: given an item's age, who to email today, how to phrase the
// escalation, and how to render one consolidated digest per recipient. It deliberately does NOT own the
// PREDICATE ("what counts as overdue") — that stays with each caller (see receiptReminderSweep.ts), because
// the predicate is irreducibly domain-specific and is where all the real risk lives. Keeping mechanism and
// policy apart is what lets a second feature (compliance, quality, …) reuse this without inheriting a query.
//
// No money (₹) ever appears in a reminder — these are counts/dates/ownership only, so the emails are safe
// for money-blind roles (an ops manager who can't see cost still gets the nudge).

export interface EscalationTier {
  minDays: number
  // Who joins the notification once the item reaches this age. 'responsible' = the item's own owner
  // (a specific person and/or a role); otherwise a fixed set of roles further up the chain.
  audience: 'responsible' | { roles: string[] }
  label: string   // human name used in escalation copy, e.g. 'operations manager'
}

// The ladder Tahsin specified: the responsible person is nudged daily from day 1; the operations manager
// joins from day 3; the plant manager from day 5. Everyone in scope keeps getting the daily digest until
// the item is resolved (it simply drops out of the sweep once done).
export const DEFAULT_LADDER: EscalationTier[] = [
  { minDays: 1, audience: 'responsible', label: 'the person responsible' },
  { minDays: 3, audience: { roles: ['ops_manager'] }, label: 'operations manager' },
  { minDays: 5, audience: { roles: ['plant_manager'] }, label: 'plant manager' },
]

export interface EscalationStatus {
  active: EscalationTier[]      // tiers already triggered (minDays <= age)
  next: EscalationTier | null   // the next tier not yet triggered
  daysToNext: number | null     // whole days until `next` triggers
}

// Pure: where an item of a given age sits on the ladder. `now` never enters here — the caller passes the
// already-computed whole-day age, so this is trivially testable.
export function escalationStatus(ageDays: number, ladder: EscalationTier[] = DEFAULT_LADDER): EscalationStatus {
  const active = ladder.filter(t => ageDays >= t.minDays)
  const next = ladder.find(t => ageDays < t.minDays) ?? null
  return { active, next, daysToNext: next ? next.minDays - ageDays : null }
}

const joinAnd = (xs: string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`

// The escalation sentence shown to the RESPONSIBLE person on each overdue line — this is the "warning about
// the escalations" Tahsin asked for. Before an item escalates it warns ("escalates to the operations
// manager tomorrow"); after, it states who it has already reached.
export function escalationNote(s: EscalationStatus): string {
  const reached = s.active.filter(t => t.audience !== 'responsible').map(t => t.label)
  if (reached.length) return `Escalated to ${joinAnd(reached)}.`
  const n = s.next
  if (n && n.audience !== 'responsible') {
    return s.daysToNext === 1
      ? `Escalates to the ${n.label} tomorrow if not actioned.`
      : `Escalates to the ${n.label} in ${s.daysToNext} days if not actioned.`
  }
  return ''
}

// One resolved recipient of one item, tagged with why they receive it (drives the framing of their line).
export interface RecipientReason { email: string; responsible: boolean }

// Resolve every email that should receive one item at its current age. Reads Users, so it is the one part
// of the mechanism that touches the DB — but it is generic (any caller's item), not tied to receipts.
// An address that qualifies both as owner and as an escalation manager keeps the 'responsible' framing,
// which is the more actionable one.
export async function recipientsForAge(
  orgId: string,
  ageDays: number,
  responsibleUids: string[],
  responsibleRoles: string[],
  ladder: EscalationTier[] = DEFAULT_LADDER,
): Promise<RecipientReason[]> {
  const { active } = escalationStatus(ageDays, ladder)
  const out = new Map<string, boolean>() // email -> responsible?
  for (const tier of active) {
    let emails: string[]
    let responsible: boolean
    if (tier.audience === 'responsible') {
      responsible = true
      const [byUid, byRole] = await Promise.all([
        emailsForUids(orgId, responsibleUids),
        emailsForRoles(orgId, responsibleRoles),
      ])
      emails = [...byUid, ...byRole]
    } else {
      responsible = false
      emails = await emailsForRoles(orgId, tier.audience.roles)
    }
    for (const e of emails) out.set(e, (out.get(e) ?? false) || responsible)
  }
  return [...out].map(([email, responsible]) => ({ email, responsible }))
}

// ── digest rendering (pure) ────────────────────────────────────────────────────────────────────────────

export interface DigestLine {
  title: string        // one-line description of the overdue item
  sourceLabel: string  // group heading, e.g. 'Purchase orders awaiting receipt'
  ageDays: number
  note: string         // escalation status shown to this recipient for this item
}

// Build one recipient's digest email from their lines. Groups by source, most-overdue first. No ₹.
export function renderReminderDigest(
  orgName: string, lines: DigestLine[], appUrl: string,
): { subject: string; html: string; text: string } {
  const groups = new Map<string, DigestLine[]>()
  for (const l of lines) {
    if (!groups.has(l.sourceLabel)) groups.set(l.sourceLabel, [])
    groups.get(l.sourceLabel)!.push(l)
  }
  for (const arr of groups.values()) arr.sort((a, b) => b.ageDays - a.ageDays)

  const n = lines.length
  const subject = `MFlow · ${n} item${n === 1 ? '' : 's'} awaiting action · ${orgName}`

  const section = (label: string, arr: DigestLine[]): string => {
    const rows = arr.map(l =>
      `<tr><td style="padding:4px 8px">${esc(l.title)}</td>`
      + `<td style="padding:4px 8px;text-align:right;white-space:nowrap">${l.ageDays}d</td>`
      + `<td style="padding:4px 8px;color:#b45309">${esc(l.note)}</td></tr>`).join('')
    return `<h3 style="margin:16px 0 4px;font-size:14px">${esc(label)}</h3>`
      + `<table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee"><tbody>${rows}</tbody></table>`
  }
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:620px;color:#111">
      <p style="font-size:15px">The following at <b>${esc(orgName)}</b> need action. Please complete them in MFlow.</p>
      ${[...groups].map(([label, arr]) => section(label, arr)).join('')}
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open MFlow →</a></p>
    </div>`
  const text = `The following at ${orgName} need action:\n\n`
    + [...groups].map(([label, arr]) =>
        `${label}\n` + arr.map(l => `  - ${l.title} · ${l.ageDays}d · ${l.note}`).join('\n')).join('\n\n')
    + `\n\n${appUrl}`
  return { subject, html, text }
}
