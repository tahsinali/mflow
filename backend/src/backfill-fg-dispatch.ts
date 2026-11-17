import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan, { DISPATCHED_STATUSES } from './models/Challan'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import { STOCK_BACKFLUSH_FROM, fgWanted, syncChallanFg } from './services/dispatchBackflush'

// One-off (2026-11-17): bought-in (outsourced) units shipped since the dispatch cutover never left their white-label
// FG stock. Takes them off, oldest dispatch first, finished goods only (packing and raw are untouched). Re-running posts
// nothing new. Dry run by default; --apply writes.
const ORG = process.argv.find(a => a.startsWith('--org='))?.slice(6) ?? 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')

;(async () => {
  await connectDB()
  const challans = await Challan.find({ orgId: ORG, status: { $in: DISPATCHED_STATUSES }, isTest: { $ne: true }, dispatchedAt: { $gte: STOCK_BACKFLUSH_FROM } })
    .sort({ dispatchedAt: 1, _id: 1 }).select('status isTest dispatchedAt clientGstin lines packingPrepaid').lean() as any[]
  const shipped = new Map<string, number>()
  const todo: unknown[] = []
  for (const c of challans) {
    const want = await fgWanted(ORG, c)
    if (!want.size) continue
    todo.push(c._id)
    for (const [sku, n] of want) shipped.set(sku, (shipped.get(sku) ?? 0) + n)
  }
  const onHand = async (sku: string) => {
    const lots = await FinishedGoodsLot.find({ orgId: ORG, source: 'white_label', clientSku: sku }).select('_id').lean()
    const rows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: { $in: lots.map(l => l._id) } }).select('delta').lean() as any[]
    return rows.reduce((s, r) => s + Number(r.delta), 0)
  }
  const before = new Map<string, number>()
  for (const sku of shipped.keys()) before.set(sku, await onHand(sku))
  if (APPLY) for (const id of todo) await syncChallanFg(ORG, id)
  const report = []
  for (const [sku, n] of shipped) report.push({ sku, shippedSinceCutover: n, onHandBefore: before.get(sku), ...(APPLY ? { onHandAfter: await onHand(sku) } : { onHandAfterExpected: Math.max(0, before.get(sku)! - n) }) })
  console.log(JSON.stringify({ apply: APPLY, challans: todo.length, report }, null, 1))
  await mongoose.disconnect()
})().catch(e => { console.error(e); process.exit(1) })
