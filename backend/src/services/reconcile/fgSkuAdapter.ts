import FinishedGoodsLot from '../../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../../models/FinishedGoodsLedger'
import type { ReconcileAdapter, ReconcilePlan } from './types'

// Finished goods counted as one total per product (itemId = clientSku), not per batch (Tahsin 2026-11-17: "only want to
// edit total stock"). The difference is spread over the SKU's batches the way dispatch draws them: a shortfall comes off
// the oldest batches first, never taking a batch below zero (what's left after that lands on the newest); extra units go
// onto the newest batch. One adjustment row per touched batch, so per-batch on-hand stays the sum of its ledger.
interface Lot { _id: unknown; jobId?: unknown; at: number; book: number }

async function load(orgId: string, clientSku: string): Promise<{ label: string; lots: Lot[] }> {
  const docs = await FinishedGoodsLot.find({ orgId, clientSku }).select('productLabel jobId receivedAt createdAt').lean() as any[]
  const sums = docs.length ? await FinishedGoodsLedger.aggregate([{ $match: { orgId, lotId: { $in: docs.map(d => d._id) } } }, { $group: { _id: '$lotId', s: { $sum: '$delta' } } }]) : []
  const book = new Map(sums.map(s => [String(s._id), Number(s.s)]))
  const lots = docs
    .map(d => ({ _id: d._id, jobId: d.jobId, at: new Date(d.receivedAt ?? d.createdAt).getTime(), book: book.get(String(d._id)) ?? 0 }))
    .sort((a, b) => a.at - b.at || String(a._id).localeCompare(String(b._id)))
  return { label: docs.find(d => d.productLabel)?.productLabel ?? clientSku, lots }
}

// Signed per-batch deltas that take the SKU's total from book to physical.
export function spreadSkuCount(lots: Lot[], physical: number): Map<string, number> {
  const out = new Map<string, number>()
  if (!lots.length) return out
  const book = lots.reduce((s, l) => s + l.book, 0)
  const add = (l: Lot, d: number) => out.set(String(l._id), (out.get(String(l._id)) ?? 0) + d)
  const newest = lots[lots.length - 1]
  if (physical > book) { add(newest, physical - book); return out }
  let take = book - physical
  for (const l of lots) {
    if (take <= 0) break
    const t = Math.min(take, Math.max(0, l.book))
    if (t > 0) { add(l, -t); take -= t }
  }
  if (take > 0) add(newest, -take)
  return out
}

function planOf(clientSku: string, label: string, lots: Lot[], physicalQty: number): ReconcilePlan {
  const book = lots.reduce((s, l) => s + l.book, 0)
  return { category: 'finished_goods_sku', itemId: clientSku, label, unit: 'units', bookOnHand: book, physicalQty,
    gap: book - physicalQty, writeOffs: [], correction: physicalQty - book, residual: 0, resultingOnHand: physicalQty }
}

export const fgSkuAdapter: ReconcileAdapter = {
  category: 'finished_goods_sku',
  async plan(orgId, itemId, physicalQty) {
    const { label, lots } = await load(orgId, itemId)
    if (!lots.length) throw new Error('fg_sku_no_batches')
    return planOf(itemId, label, lots, physicalQty)
  },
  async commit(orgId, itemId, physicalQty, userId) {
    const { label, lots } = await load(orgId, itemId)
    if (!lots.length) throw new Error('fg_sku_no_batches')
    const deltas = spreadSkuCount(lots, physicalQty)
    const byId = new Map(lots.map(l => [String(l._id), l]))
    const rows = [...deltas].filter(([, d]) => d !== 0).map(([id, d]) => ({
      orgId, lotId: byId.get(id)!._id, ...(byId.get(id)!.jobId ? { jobId: byId.get(id)!.jobId } : {}), delta: d, reason: 'adjustment',
      adjustReason: `physical reconciliation ${new Date().toISOString().slice(0, 10)}`, createdBy: userId,
    }))
    if (rows.length) await FinishedGoodsLedger.insertMany(rows)
    return planOf(itemId, label, lots, physicalQty)
  },
}
