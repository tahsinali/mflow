// MIS callout: client POs whose dispatch target date falls in the month but that have NO GRN on file
// (Tahsin 2026-11-03). Revenue is booked on dispatch, but until the client's GRN arrives nothing confirms
// what they accepted — so a dispatched PO with no GRN is revenue at risk, and an undispatched one is a
// missed or late order.
//
// A PO = one member of a run (PoDraft.sourcePos; legacy single-PO runs use the run's own poNumber). The
// month is the run's dispatchTargetDate (the date that drives scheduling + display), in IST. Runs still
// in review/buffering or discarded aren't confirmed orders; a PO closed as "Will not fulfill" stays listed with that reason.
// "Has a GRN" = any GRN upload on its GrnReceipt, or any live GRN document filed against it.
// Each PO carries the reason it was closed (PoCloseout.closeNote) — a client-cancelled PO stays listed, but says so,
// so it doesn't read as an order we failed to fulfil.

import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import GrnReceipt from '../models/GrnReceipt'
import GrnDocument from '../models/GrnDocument'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import MisAlertDismissal from '../models/MisAlertDismissal'
import { istMonthRange } from './misMonth'

export interface MissingGrnPo {
  poNumber: string
  clientGstin: string
  clientName: string
  dispatchTargetDate: string        // YYYY-MM-DD (IST)
  runStatus: string                 // created | completed | expired
  dispatches: number                // dispatched challans carrying this PO
  dispatchedValue: number           // ₹ ex-GST on those challans (units × invoiced price)
  sharedChallan: boolean            // a challan also carried other POs → value includes theirs
  lastDispatchedAt: string | null   // YYYY-MM-DD (IST)
  closeNote: string | null          // why it was closed (the reason picked at close), null ⇒ not closed / none given
  closedAt: string | null           // YYYY-MM-DD (IST)
  dismissed: boolean                // taken off the alarm by a person (and not dispatched since)
}

const LIVE_RUN = ['created', 'completed', 'expired'] as const
const istDay = (d: Date) => new Date(+new Date(d) + 5.5 * 3600e3).toISOString().slice(0, 10)

export async function missingGrnPos(orgId: string, month: string): Promise<MissingGrnPo[]> {
  const { start, end } = istMonthRange(month)
  const runs = await PoDraft.find({ orgId, status: { $in: [...LIVE_RUN] }, dispatchTargetDate: { $gte: start, $lt: end } })
    .select('poNumber clientGstin clientName sourcePos dispatchTargetDate status').lean().then(r => withoutVoid(orgId, r)) as any[]

  const pos = new Map<string, MissingGrnPo>()
  for (const r of runs) {
    const members = r.sourcePos?.length ? r.sourcePos : [{ poNumber: r.poNumber, clientGstin: r.clientGstin }]
    for (const m of members) {
      const poNumber = String(m.poNumber ?? '').trim()
      if (!poNumber) continue
      const clientGstin = String(m.clientGstin ?? r.clientGstin ?? '')
      const key = `${clientGstin}::${poNumber}`
      if (pos.has(key)) continue
      pos.set(key, { poNumber, clientGstin, clientName: r.clientName ?? clientGstin, dispatchTargetDate: istDay(r.dispatchTargetDate),
        runStatus: r.status, dispatches: 0, dispatchedValue: 0, sharedChallan: false, lastDispatchedAt: null, closeNote: null, closedAt: null, dismissed: false })
    }
  }
  if (!pos.size) return []
  const poNumbers = [...new Set([...pos.values()].map(p => p.poNumber))]

  const withGrn = new Set<string>()
  const receipts = await GrnReceipt.find({ orgId, poNumber: { $in: poNumbers }, 'grns.0': { $exists: true } })
    .select('poNumber clientGstin').lean() as any[]
  for (const g of receipts) withGrn.add(`${g.clientGstin}::${g.poNumber}`)
  const docs = await GrnDocument.find({ orgId, poNumber: { $in: poNumbers }, removedAt: null })
    .select('poNumber clientGstin').lean() as any[]
  for (const d of docs) withGrn.add(`${d.clientGstin}::${d.poNumber}`)
  for (const k of withGrn) pos.delete(k)
  if (!pos.size) return []

  const challans = await Challan.find({ orgId, status: { $in: [...DISPATCHED_STATUSES] }, poNumbers: { $in: [...new Set([...pos.values()].map(p => p.poNumber))] } })
    .select('clientGstin poNumbers dispatchedAt lines.dispatchedUnits lines.unitSellPrice').lean() as any[]
  for (const c of challans) {
    const value = (c.lines ?? []).reduce((s: number, l: any) => s + (Number(l.dispatchedUnits) || 0) * (Number(l.unitSellPrice) || 0), 0)
    for (const po of c.poNumbers ?? []) {
      const p = pos.get(`${c.clientGstin}::${po}`)
      if (!p) continue
      p.dispatches += 1
      p.dispatchedValue = Math.round((p.dispatchedValue + value) * 100) / 100
      if ((c.poNumbers ?? []).length > 1) p.sharedChallan = true
      const day = c.dispatchedAt ? istDay(c.dispatchedAt) : null
      if (day && (!p.lastDispatchedAt || day > p.lastDispatchedAt)) p.lastDispatchedAt = day
    }
  }
  const closeouts = await PoCloseout.find({ orgId, poNumber: { $in: [...new Set([...pos.values()].map(p => p.poNumber))] } })
    .select('poNumber clientGstin closeNote closedAt').lean() as any[]
  for (const c of closeouts) {
    const p = pos.get(`${c.clientGstin}::${c.poNumber}`)
    if (!p) continue
    p.closeNote = c.closeNote ?? null
    p.closedAt = c.closedAt ? istDay(c.closedAt) : null
  }
  // Dismissed by a person — unless it has been dispatched since (then it is back: revenue waiting on a GRN).
  const dismissals = await MisAlertDismissal.find({ orgId, kind: 'missing_grn', poNumber: { $in: [...new Set([...pos.values()].map(p => p.poNumber))] } })
    .select('poNumber clientGstin dispatchesAt').lean() as any[]
  for (const d of dismissals) {
    const p = pos.get(`${d.clientGstin}::${d.poNumber}`)
    if (p && p.dispatches <= (d.dispatchesAt ?? 0)) p.dismissed = true
  }
  // Dispatched first (revenue already booked, nothing confirming it), biggest ₹ first; then by target date.
  return [...pos.values()].sort((a, b) =>
    (b.dispatches > 0 ? 1 : 0) - (a.dispatches > 0 ? 1 : 0) || b.dispatchedValue - a.dispatchedValue || a.dispatchTargetDate.localeCompare(b.dispatchTargetDate))
}
