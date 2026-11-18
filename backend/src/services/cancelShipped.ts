import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import Invoice from '../models/Invoice'
import AccountEntry from '../models/AccountEntry'
import Payment from '../models/Payment'
import GrnReceipt from '../models/GrnReceipt'
import SystemFlag from '../models/SystemFlag'
import { localDateKey } from './attendance'
import { VOID_REASON_CODES } from './voidPos'
import { closeReasonCodeOf } from './closeReasons'

// Cancelling a PO that has already shipped some of it (Tahsin 2026-11-18). A PO is always cancelled whole. If anything
// went out, the person must choose: KEEP the shipped part (it stays a real dispatch and invoice, and the PO counts only
// what shipped — services/voidPos) or DELETE every shipped quantity (the dispatches and their invoices are voided, stock
// goes back, receivables are cancelled — the PO then counts nothing). Delete only while it is still safe to undo:
//   · no GRN on the PO (the client has acknowledged nothing) — and no dispatch on it already reconciled
//   · every dispatch is this PO's alone (a multi-PO challan can't be half-undone)
//   · every dispatch has its invoice, and no payment is recorded against it (receivable still open, no payment line)
//   · every invoice is dated this calendar month (IST): an earlier month's may already be in the CA's GSTR-1
// Otherwise the answer is a credit note through the CA, and only KEEP is offered.

export const isVoidReason = (note: string) => (VOID_REASON_CODES as readonly string[]).includes(closeReasonCodeOf(note) ?? '')

export interface ShippedDispatch { challanId: string; invoiceNo: string | null; date: string | null; units: number }
export type DeleteBlocker =
  | { code: 'grn_received' }
  | { code: 'multi_po_dispatch'; invoiceNo: string | null }
  | { code: 'no_invoice'; challanId: string }
  | { code: 'payment_recorded'; invoiceNo: string | null }
  | { code: 'previous_month'; invoiceNo: string | null; date: string }
export interface ShippedCheck { shippedUnits: number; dispatches: ShippedDispatch[]; deleteAllowed: boolean; blocker: DeleteBlocker | null }

/** What has gone out on one PO, and whether deleting it all is still allowed (and if not, the first reason why). */
export async function shippedCheck(orgId: string, poNumber: string, clientGstin: string, tz = 'Asia/Kolkata', now: Date = new Date()): Promise<ShippedCheck> {
  const challans = await Challan.find({ orgId, poNumbers: poNumber, clientGstin, status: { $in: [...DISPATCHED_STATUSES] } })
    .select('poNumbers status dispatchedAt createdAt lines.dispatchedUnits invoiceNo').sort({ dispatchedAt: 1 }).lean() as any[]
  const units = (c: any) => ((c.lines as any[]) ?? []).reduce((a, l) => a + (Number(l.dispatchedUnits) || 0), 0)
  const day = (d: Date | null | undefined) => (d ? localDateKey(new Date(d), tz) : null)
  const dispatches: ShippedDispatch[] = challans.map(c => ({ challanId: String(c._id), invoiceNo: c.invoiceNo ?? null, date: day(c.dispatchedAt ?? c.createdAt), units: units(c) }))
  const shippedUnits = dispatches.reduce((a, d) => a + d.units, 0)
  if (!shippedUnits) return { shippedUnits: 0, dispatches: [], deleteAllowed: false, blocker: null }

  const blocker = await (async (): Promise<DeleteBlocker | null> => {
    if (challans.some(c => c.status !== 'dispatched') || (await GrnReceipt.exists({ orgId, poNumber, clientGstin }))) return { code: 'grn_received' }
    const multi = challans.find(c => ((c.poNumbers as string[]) ?? []).length !== 1)
    if (multi) return { code: 'multi_po_dispatch', invoiceNo: multi.invoiceNo ?? null }
    const ids = challans.map(c => c._id)
    const [invoices, ars, pays] = await Promise.all([
      Invoice.find({ orgId, challanId: { $in: ids } }).select('challanId invoiceNo invoiceDate').lean() as Promise<any[]>,
      AccountEntry.find({ orgId, 'source.kind': 'challan', 'source.id': { $in: ids } }).select('source.id status').lean() as Promise<any[]>,
      Payment.find({ orgId, status: { $ne: 'parked' }, 'lines.invoice.id': { $in: ids } }).select('lines.invoice.id').lean() as Promise<any[]>,
    ])
    const invOf = new Map(invoices.map(i => [String(i.challanId), i]))
    const missing = challans.find(c => !invOf.has(String(c._id)))
    if (missing) return { code: 'no_invoice', challanId: String(missing._id) }
    const paidIds = new Set(pays.flatMap(p => ((p.lines as any[]) ?? []).map(l => String(l.invoice?.id ?? ''))))
    const settled = new Set(ars.filter(a => a.status !== 'open').map(a => String(a.source?.id)))
    const paid = challans.find(c => paidIds.has(String(c._id)) || settled.has(String(c._id)))
    if (paid) return { code: 'payment_recorded', invoiceNo: paid.invoiceNo ?? null }
    const thisMonth = localDateKey(now, tz).slice(0, 7)
    for (const c of challans) {
      const inv = invOf.get(String(c._id))
      const d = day(inv.invoiceDate) ?? ''
      if (d.slice(0, 7) !== thisMonth) return { code: 'previous_month', invoiceNo: inv.invoiceNo ?? null, date: d }
    }
    return null
  })()
  return { shippedUnits, dispatches, deleteAllowed: !blocker, blocker }
}

export class DeleteRefused extends Error {
  constructor(public check: ShippedCheck) { super('delete_not_allowed') }
}

/** DELETE: undo every dispatch on this PO — challan and invoice voided (numbers kept, never reused), the stock it took
 *  given back, the receivable cancelled. Re-checks the guards first and refuses (DeleteRefused) if any now fails. The
 *  caller closes the PO afterwards. */
export async function deleteShipped(orgId: string, uid: string, poNumber: string, clientGstin: string, note: string,
  tz = 'Asia/Kolkata', now: Date = new Date()): Promise<{ voided: string[] }> {
  const check = await shippedCheck(orgId, poNumber, clientGstin, tz, now)
  if (!check.deleteAllowed) throw new DeleteRefused(check)
  const { syncChallanStock } = await import('./dispatchBackflush')
  const voided: string[] = []
  for (const d of check.dispatches) {
    // Only from 'dispatched': a GRN reconciling it in the meantime moves it on, and then it is not ours to undo.
    const r = await Challan.updateOne({ _id: d.challanId, orgId, status: 'dispatched' },
      { $set: { status: 'void', voidedAt: now, voidedBy: uid, voidNote: note } })
    if (r.modifiedCount !== 1) continue
    await Invoice.updateOne({ orgId, challanId: d.challanId }, { $set: { voidedAt: now, voidedBy: uid } })
    await AccountEntry.updateMany({ orgId, 'source.kind': 'challan', 'source.id': d.challanId, status: 'open' }, { $set: { status: 'cancelled' } })
    // Bought-in goods it couldn't cover are no longer owed by anything.
    await SystemFlag.updateMany({ orgId, type: 'fg_dispatch_no_stock', status: { $ne: 'resolved' }, 'payload.challanId': d.challanId },
      { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } })
    try { await syncChallanStock(orgId, d.challanId) } catch (e) { console.error('[cancel delete] stock give-back failed (rerun the sync):', e) }
    voided.push(d.invoiceNo ?? d.challanId)
  }
  return { voided }
}
