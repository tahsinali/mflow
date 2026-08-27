import MaterialPO from '../models/MaterialPO'
import GrainLot from '../models/GrainLot'
import MaterialLedger from '../models/MaterialLedger'
import ConsumableLedger from '../models/ConsumableLedger'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import { computeOnHand } from './materials'
import { computeOnHandByLot } from './finishedGoods'
import { refreshPayableAmountForPo } from './accountEntries'

// Statuses that mean a raw/intermediate lot is still safe to un-receive: only a quarantined lot has
// written no ledger row and been drawn by nobody. Anything released/consumed is off-limits (pre-release
// policy) — reversing it would corrupt on-hand and traceability.
const RAW_REVERSIBLE = ['quarantined']

export interface ReverseResult { status: string }

// Reverse one goods-receipt event: unwind the stock it booked, decrement the PO lines it advanced, and
// stamp the receipt reversed (kept for audit). Kind-aware. Throws opaque messages for the route to map.
export async function reverseReceipt(opts: {
  orgId: string; poId: string; receiptId: string; by: string
}): Promise<ReverseResult> {
  const po = await MaterialPO.findOne({ _id: opts.poId, orgId: opts.orgId })
  if (!po) throw new Error('po_not_found')
  const kind = String(po.get('kind') || 'packing')
  const receipts = po.get('receipts') as any[]
  const receipt = receipts.find(r => String(r._id) === opts.receiptId)
  if (!receipt) throw new Error('receipt_not_found')
  if (receipt.reversedAt) throw new Error('receipt_already_reversed')
  const recLines = (receipt.lines as any[] | undefined) ?? []
  if (recLines.length === 0) throw new Error('receipt_not_reversible')   // pre-feature receipt, not self-describing

  // --- Reversibility check (kind-specific). Must run BEFORE the atomic claim below so a
  // not-reversible receipt is refused without ever being stamped as reversed. ---
  let lotIds: any[] = []
  if (kind === 'raw' || kind === 'intermediate') {
    lotIds = (receipt.lotIds as any[] | undefined) ?? []
    const lots = await GrainLot.find({ _id: { $in: lotIds }, orgId: opts.orgId })
    // Every minted lot must still be quarantined (none released/drawn) or the whole reversal is refused.
    if (lots.length !== lotIds.length || lots.some(l => !RAW_REVERSIBLE.includes(String(l.get('status')))))
      throw new Error('receipt_not_reversible')
  } else if (kind === 'packing' || kind === 'consumable') {
    // Fungible stock: can't reverse more than is currently on-hand for each material.
    const Ledger: any = kind === 'packing' ? MaterialLedger : ConsumableLedger
    const idField = kind === 'packing' ? 'materialId' : 'consumableId'
    const matIds = recLines.map(l => String(l.materialId))
    const deltas = await Ledger.find({ orgId: opts.orgId, [idField]: { $in: matIds } }).select(`${idField} delta`).lean()
    const onHand = computeOnHand(deltas.map((d: any) => ({ materialId: String(d[idField]), delta: d.delta })))
    if (recLines.some(l => (onHand[String(l.materialId)] ?? 0) < l.qty)) throw new Error('receipt_not_reversible')
  } else {
    // whitelabel — finished-goods stock, not a quarantined grain lot. Every minted FG lot must still
    // be fully on-hand (untouched by dispatch/consumption) or the whole reversal is refused; a lot
    // that's been shipped can't be un-received without corrupting FG on-hand and traceability.
    lotIds = (receipt.lotIds as any[] | undefined) ?? []
    const lots = await FinishedGoodsLot.find({ _id: { $in: lotIds }, orgId: opts.orgId })
    if (lots.length !== lotIds.length) throw new Error('receipt_not_reversible')
    const deltas = await FinishedGoodsLedger.find({ orgId: opts.orgId, lotId: { $in: lotIds } })
      .select('lotId delta').lean()
    const onHand = computeOnHandByLot(deltas.map((d: any) => ({ lotId: String(d.lotId), delta: d.delta })))
    if (lots.some(l => (onHand[String(l._id)] ?? 0) !== l.get('producedQty')))
      throw new Error('receipt_not_reversible')
  }

  // --- Atomic claim. Two concurrent reverses can both pass the checks above (both read the doc
  // before either writes), so the actual "am I the one allowed to unwind stock" decision is made
  // here via a single conditional update: only a receipt still lacking reversedAt gets claimed, and
  // only one concurrent caller can win that update. The loser sees claimed === null and throws
  // receipt_already_reversed without touching any stock. ---
  const claimed = await MaterialPO.findOneAndUpdate(
    { _id: opts.poId, orgId: opts.orgId,
      receipts: { $elemMatch: { _id: receipt._id, reversedAt: { $exists: false } } } },
    { $set: { 'receipts.$.reversedAt': new Date(), 'receipts.$.reversedBy': opts.by } },
    { new: true },
  )
  if (!claimed) throw new Error('receipt_already_reversed')   // a concurrent reverse won the race

  // --- Unwind: only the claim winner performs this, so it can never run twice for one receipt. ---
  if (kind === 'raw' || kind === 'intermediate') {
    await GrainLot.deleteMany({ _id: { $in: lotIds }, orgId: opts.orgId, status: 'quarantined' })
  } else if (kind === 'packing' || kind === 'consumable') {
    const Ledger: any = kind === 'packing' ? MaterialLedger : ConsumableLedger
    const idField = kind === 'packing' ? 'materialId' : 'consumableId'
    await Ledger.insertMany(recLines.map(l => ({
      orgId: opts.orgId, [idField]: l.materialId, delta: -l.qty, reason: 'receipt_reversal',
      poId: po._id, createdBy: opts.by,
    })))
  } else {
    await FinishedGoodsLot.deleteMany({ _id: { $in: lotIds }, orgId: opts.orgId })
    await FinishedGoodsLedger.deleteMany({ orgId: opts.orgId, lotId: { $in: lotIds } })
  }

  // --- Shared tail: decrement the lines this receipt advanced (floor at 0), recompute status, save.
  // reversedAt/reversedBy are already stamped by the claim above — operate on `claimed`, not `po`. ---
  const lines = claimed.get('lines') as any[]
  for (const rl of recLines) {
    const l = lines[rl.index]
    if (l) l.qtyReceived = Math.max(0, (l.qtyReceived ?? 0) - rl.qty)
  }
  const anyReceived = lines.some(l => (l.qtyReceived ?? 0) > 0)
  const allDone = lines.every(l => (l.qtyReceived ?? 0) >= l.qtyOrdered)
  if (allDone) {
    // Over-receipt edge: still fully covered after unwinding this receipt → remains auto-closed.
    claimed.set({ status: 'closed', closeReason: 'fully_received', closedBy: opts.by, closedAt: new Date() })
  } else {
    // Reopened into live work — drop any close-out stamp so it re-enters receivable/history views.
    claimed.set({
      status: anyReceived ? 'partially_received' : 'approved',
      closeReason: undefined, closedBy: undefined, closedByName: undefined, closedAt: undefined,
    })
  }
  await claimed.save()
  // The payable is a snapshot of this PO's lines, and un-receiving goods changes what it should say —
  // nothing else recomputes it, so a reversal used to leave a stale ₹ standing in Payables. Restate
  // the AMOUNT only: a reversal is a stock correction, so it must not reopen or un-settle the entry
  // (see refreshPayableAmountForPo). Swallowed — a stock unwind that already happened must not be
  // reported as a failure because the AP restatement tripped.
  await refreshPayableAmountForPo(opts.orgId, claimed).catch(e => console.error('[ap reversal]', e))
  return { status: claimed.get('status') }
}
