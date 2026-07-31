import MaterialPO from '../models/MaterialPO'
import GrainLot from '../models/GrainLot'
import MaterialLedger from '../models/MaterialLedger'
import ConsumableLedger from '../models/ConsumableLedger'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import { computeOnHand } from './materials'
import { computeOnHandByLot } from './finishedGoods'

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

  if (kind === 'raw' || kind === 'intermediate') {
    const lotIds = (receipt.lotIds as any[] | undefined) ?? []
    const lots = await GrainLot.find({ _id: { $in: lotIds }, orgId: opts.orgId })
    // Every minted lot must still be quarantined (none released/drawn) or the whole reversal is refused.
    if (lots.length !== lotIds.length || lots.some(l => !RAW_REVERSIBLE.includes(String(l.get('status')))))
      throw new Error('receipt_not_reversible')
    await GrainLot.deleteMany({ _id: { $in: lotIds }, orgId: opts.orgId, status: 'quarantined' })
  } else if (kind === 'packing' || kind === 'consumable') {
    // Fungible stock: can't reverse more than is currently on-hand for each material.
    const Ledger: any = kind === 'packing' ? MaterialLedger : ConsumableLedger
    const idField = kind === 'packing' ? 'materialId' : 'consumableId'
    const matIds = recLines.map(l => String(l.materialId))
    const deltas = await Ledger.find({ orgId: opts.orgId, [idField]: { $in: matIds } }).select(`${idField} delta`).lean()
    const onHand = computeOnHand(deltas.map((d: any) => ({ materialId: String(d[idField]), delta: d.delta })))
    if (recLines.some(l => (onHand[String(l.materialId)] ?? 0) < l.qty)) throw new Error('receipt_not_reversible')
    await Ledger.insertMany(recLines.map(l => ({
      orgId: opts.orgId, [idField]: l.materialId, delta: -l.qty, reason: 'receipt_reversal',
      poId: po._id, createdBy: opts.by,
    })))
  } else {
    // whitelabel — finished-goods stock, not a quarantined grain lot. Every minted FG lot must still
    // be fully on-hand (untouched by dispatch/consumption) or the whole reversal is refused; a lot
    // that's been shipped can't be un-received without corrupting FG on-hand and traceability.
    const lotIds = (receipt.lotIds as any[] | undefined) ?? []
    const lots = await FinishedGoodsLot.find({ _id: { $in: lotIds }, orgId: opts.orgId })
    if (lots.length !== lotIds.length) throw new Error('receipt_not_reversible')
    const deltas = await FinishedGoodsLedger.find({ orgId: opts.orgId, lotId: { $in: lotIds } })
      .select('lotId delta').lean()
    const onHand = computeOnHandByLot(deltas.map((d: any) => ({ lotId: String(d.lotId), delta: d.delta })))
    if (lots.some(l => (onHand[String(l._id)] ?? 0) !== l.get('producedQty')))
      throw new Error('receipt_not_reversible')
    await FinishedGoodsLot.deleteMany({ _id: { $in: lotIds }, orgId: opts.orgId })
    await FinishedGoodsLedger.deleteMany({ orgId: opts.orgId, lotId: { $in: lotIds } })
  }

  // Decrement the lines this receipt advanced (floor at 0), recompute status, stamp the receipt.
  const lines = po.get('lines') as any[]
  for (const rl of recLines) {
    const l = lines[rl.index]
    if (l) l.qtyReceived = Math.max(0, (l.qtyReceived ?? 0) - rl.qty)
  }
  const anyReceived = lines.some(l => (l.qtyReceived ?? 0) > 0)
  const allDone = lines.every(l => (l.qtyReceived ?? 0) >= l.qtyOrdered)
  po.set('status', allDone ? 'received' : anyReceived ? 'partially_received' : 'approved')
  receipt.reversedAt = new Date()
  receipt.reversedBy = opts.by
  po.markModified('receipts')
  await po.save()
  return { status: po.get('status') }
}
