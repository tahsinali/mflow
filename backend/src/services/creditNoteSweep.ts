import AccountEntry from '../models/AccountEntry'
import Challan from '../models/Challan'
import CreditNote from '../models/CreditNote'
import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'
import { emailCriticalFlag } from './flagEmail'
import { upsertReceivableForCreditNote } from './accountEntries'

// Daily credit-note aging sweep (slice 5). Rides the finance digest's 07:00 cron (/accounts/sweep) — no new
// Scheduler job. Three alarms, one open flag per (type, credit note), kept in step with the row: raised,
// escalated, or resolved as the row moves. Plus a self-heal of the AR credit (slice 4) in case a confirm's
// best-effort AR write failed.
//
//   debit_note_unconfirmed — a debit note has waited ≥ 7 days for a human (awaiting or parked).
//   credit_note_unexported — issued, never sent to the CA, and its month is over. D16: with no IRN recorded
//                            back (D17) this is the ONLY completeness check MFlow has. Critical once the
//                            GSTR-1 due date (11th of the next month) has passed.
//   credit_note_deadline   — D20: a credit note can only reduce tax if declared by 30 November after the end
//                            of the supply's financial year. Warning inside 60 days, critical inside 14.

const DAY = 86_400_000
const IST = 5.5 * 3600_000
const AUDIENCE = ['plant_manager', 'ops_manager', 'accountant']
export const UNCONFIRMED_AFTER_DAYS = 7
type Severity = 'warning' | 'critical'

const istParts = (d: Date) => { const x = new Date(d.getTime() + IST); return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate() } }
const istDayStart = (d: Date) => { const p = istParts(d); return new Date(Date.UTC(p.y, p.m, p.d) - IST) }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Pure: the last day a credit for a supply on `supplyDate` can reduce tax — 30 Nov after the FY (Apr–Mar,
// IST) of the supply ends. Returns the IST start of 1 December, i.e. the first instant it is too late.
export function creditDeadline(supplyDate: Date): Date {
  const p = istParts(supplyDate)
  const fyEndYear = p.m >= 3 ? p.y + 1 : p.y
  return new Date(Date.UTC(fyEndYear, 11, 1) - IST)
}

// Pure: deadline alarm level, or null when there's comfortable time.
export function deadlineLevel(deadline: Date, now: Date): { severity: Severity; daysLeft: number } | null {
  const daysLeft = Math.floor((deadline.getTime() - istDayStart(now).getTime()) / DAY) - 1   // whole days left INCLUDING 30 Nov
  if (daysLeft <= 14) return { severity: 'critical', daysLeft }
  if (daysLeft <= 60) return { severity: 'warning', daysLeft }
  return null
}

// Pure: is an issued-but-unexported credit note late for the CA? Its month must be over (warning); once the
// 11th of the following month — the GSTR-1 due date — has passed, critical.
export function unexportedLevel(creditNoteDate: Date, now: Date): { severity: Severity; period: string; due: string } | null {
  const c = istParts(creditNoteDate), n = istParts(now)
  const monthsLater = (n.y - c.y) * 12 + (n.m - c.m)
  if (monthsLater <= 0) return null
  const dueM = (c.m + 1) % 12, dueY = c.m === 11 ? c.y + 1 : c.y
  const late = monthsLater > 1 || n.d > 11
  return { severity: late ? 'critical' : 'warning', period: `${MONTHS[c.m]} ${c.y}`, due: `11 ${MONTHS[dueM]} ${dueY}` }
}

// Keep exactly one open flag per (type, credit note) in step with `want`. Escalation to critical re-pages
// (emailCriticalFlag) — emitFlag only pages on creation.
async function syncFlag(orgId: string, type: string, cnId: string, want: { severity: Severity; message: string } | null, now: Date): Promise<'raised' | 'escalated' | 'resolved' | null> {
  const open = await SystemFlag.findOne({ orgId, type, 'payload.creditNoteId': cnId, status: { $ne: 'resolved' } })
  if (!want) {
    if (!open) return null
    await SystemFlag.updateOne({ _id: open._id }, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } })
    return 'resolved'
  }
  if (!open) {
    await emitFlag({ orgId, type, severity: want.severity, message: want.message, source: 'credit_notes', audience: AUDIENCE, payload: { creditNoteId: cnId } })
    return 'raised'
  }
  if (open.get('severity') === want.severity && open.get('message') === want.message) return null
  const escalated = want.severity === 'critical' && open.get('severity') !== 'critical'
  await SystemFlag.updateOne({ _id: open._id }, { $set: { severity: want.severity, message: want.message, ...(escalated ? { status: 'open' } : {}) } })
  if (escalated) await emailCriticalFlag({ orgId, type, severity: 'critical', message: want.message })
  return escalated ? 'escalated' : null
}

const inr = (n: number | null | undefined) => `₹${(n ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const day = (d: Date) => { const p = istParts(d); return `${p.d} ${MONTHS[p.m]} ${p.y}` }

export interface CreditNoteSweepResult { orgId: string; raised: number; escalated: number; resolved: number; arHealed: number }

export async function creditNoteSweep(orgId: string, now: Date = new Date()): Promise<CreditNoteSweepResult> {
  const out: CreditNoteSweepResult = { orgId, raised: 0, escalated: 0, resolved: 0, arHealed: 0 }
  const tally = (r: string | null) => { if (r === 'raised') out.raised++; else if (r === 'escalated') out.escalated++; else if (r === 'resolved') out.resolved++ }
  const rows = await CreditNote.find({ orgId }).select('-debitNote.pdf').lean() as any[]

  // Supply date for the D20 deadline: the original invoice once confirmed; before that, the PO's earliest
  // dispatch to this client (conservative — the earliest possible supply gives the earliest deadline); the
  // debit note's own date only when we know nothing else.
  const pending = rows.filter(r => r.status === 'awaiting_confirmation' || r.status === 'parked')
  const pos = [...new Set(pending.map(r => r.debitNote?.poNo).filter(Boolean))]
  const firstDispatch = new Map<string, Date>()
  if (pos.length) {
    const chs = await Challan.find({ orgId, poNumbers: { $in: pos }, dispatchedAt: { $ne: null } }).select('clientGstin poNumbers dispatchedAt').lean() as any[]
    for (const c of chs) for (const po of c.poNumbers ?? []) {
      const k = `${c.clientGstin}|${po}`, prev = firstDispatch.get(k)
      if (!prev || new Date(c.dispatchedAt) < prev) firstDispatch.set(k, new Date(c.dispatchedAt))
    }
  }

  for (const r of rows) {
    const id = String(r._id)
    const dn = r.debitNote ?? {}
    const who = `${dn.number ?? 'debit note'} from ${r.clientName ?? 'client'} (${inr(dn.total)})`
    const isPending = r.status === 'awaiting_confirmation' || r.status === 'parked'
    const unexported = r.status === 'confirmed'
    const nonGst = r.kind === 'non_gst'

    // 1. Waiting on a human.
    const age = Math.floor((istDayStart(now).getTime() - istDayStart(new Date(r.createdAt)).getTime()) / DAY)
    tally(await syncFlag(orgId, 'debit_note_unconfirmed', id, isPending && age >= UNCONFIRMED_AFTER_DAYS
      ? { severity: 'warning', message: `Debit note ${who} has waited ${age} days for a credit note${r.status === 'parked' ? ' (parked — needs a look)' : ''}. ${nonGst ? 'It carries no GST: enter the invoice it was deducted from and issue the non-GST credit note.' : 'Until one is issued we pay output GST on goods the client did not accept.'}` }
      : null, now))

    // 2. Issued but never sent to the CA.
    const lvl = unexported && r.creditNoteDate ? unexportedLevel(new Date(r.creditNoteDate), now) : null
    tally(await syncFlag(orgId, 'credit_note_unexported', id, lvl
      ? { severity: lvl.severity, message: `Credit note ${r.creditNoteNo} (${day(new Date(r.creditNoteDate))}, ${inr(r.totals?.total)}, ${r.clientName ?? ''}) was issued but never exported to the CA. ${nonGst ? `It carries no GST, but the CA books it with ${lvl.period}'s accounts.` : `It belongs in the GSTR-1 for ${lvl.period}, due ${lvl.due}.`}` }
      : null, now))

    // 3. The 30-November deadline, for anything not yet in front of the CA.
    let want: { severity: Severity; message: string } | null = null
    if ((isPending || unexported) && !nonGst) {   // no GST to reduce, so no GST deadline
      const supply = unexported && r.invoiceDate ? new Date(r.invoiceDate)
        : firstDispatch.get(`${r.clientGstin}|${dn.poNo}`) ?? (dn.date ? new Date(dn.date) : null)
      if (supply) {
        const deadline = creditDeadline(supply)
        const lv = deadlineLevel(deadline, now)
        const lastDay = day(new Date(deadline.getTime() - DAY))
        if (lv) want = {
          severity: lv.severity,
          message: lv.daysLeft < 0
            ? `${isPending ? `Debit note ${who}` : `Credit note ${r.creditNoteNo}`}: the GST deadline (${lastDay}) has passed — it can now only be a commercial credit, not a tax reduction.`
            : `${isPending ? `Debit note ${who} still has no credit note` : `Credit note ${r.creditNoteNo} has not been sent to the CA`}. The last day it can reduce GST is ${lastDay} (${lv.daysLeft === 0 ? 'today' : `${lv.daysLeft} days`}).`,
        }
      }
    }
    tally(await syncFlag(orgId, 'credit_note_deadline', id, want, now))
  }

  // Self-heal slice 4: every issued credit note has its AR credit.
  const issued = rows.filter(r => r.status === 'confirmed' || r.status === 'exported')
  if (issued.length) {
    const booked = new Set((await AccountEntry.find({ orgId, 'source.kind': 'credit_note' }).distinct('source.id')).map(String))
    for (const r of issued) if (!booked.has(String(r._id))) { await upsertReceivableForCreditNote(orgId, r); out.arHealed++ }
  }
  return out
}

export async function creditNoteSweepAllOrgs(now: Date = new Date()): Promise<CreditNoteSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: CreditNoteSweepResult[] = []
  for (const o of orgs as any[]) {
    try { out.push(await creditNoteSweep(o.slug, now)) }
    catch (err) { console.error('[credit-note-sweep] org failed', o.slug, err) }
  }
  return out
}
