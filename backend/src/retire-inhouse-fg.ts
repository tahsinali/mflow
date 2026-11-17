import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'

// One-off (2026-11-17): in-house finished-goods batches were only ever added by a job's Box & Carton step and taken off
// by job dispatches. Jobs stopped running inventory on 2026-09-26, so these batches (last movement 2026-09-13) neither
// grow nor drain, and their ~₹15.6L (at sell price) is stock that isn't there: dispatch now takes the inputs (raw,
// packing) instead. Each in-house batch with a non-zero balance gets one adjustment row bringing it to 0, dated now, so
// valuation as of any earlier date is unchanged. Bought-in (white-label) batches are untouched. Re-running posts
// nothing. Dry run by default; --apply writes.
const ORG = process.argv.find(a => a.startsWith('--org='))?.slice(6) ?? 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')
const NOTE = 'retired: in-house FG no longer tracked (jobs left inventory 2026-09-26)'

;(async () => {
  await connectDB()
  const lots = await FinishedGoodsLot.find({ orgId: ORG, source: { $ne: 'white_label' } }).select('productLabel clientSku batchCode unitSellPrice jobId').lean() as any[]
  const sums = await FinishedGoodsLedger.aggregate([{ $match: { orgId: ORG, lotId: { $in: lots.map(l => l._id) } } }, { $group: { _id: '$lotId', s: { $sum: '$delta' } } }])
  const onHand = new Map(sums.map(s => [String(s._id), Number(s.s)]))
  const rows: any[] = []
  let units = 0, value = 0, negUnits = 0
  const byProduct = new Map<string, number>()
  for (const l of lots) {
    const oh = onHand.get(String(l._id)) ?? 0
    if (oh === 0) continue
    rows.push({ orgId: ORG, lotId: l._id, ...(l.jobId ? { jobId: l.jobId } : {}), delta: -oh, reason: 'adjustment', adjustReason: NOTE, createdBy: 'retire-inhouse-fg' })
    if (oh > 0) { units += oh; value += oh * (Number(l.unitSellPrice) || 0) } else negUnits += oh
    const k = l.productLabel ?? l.clientSku ?? '?'
    byProduct.set(k, (byProduct.get(k) ?? 0) + oh)
  }
  const top = [...byProduct].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([product, u]) => ({ product, units: u }))
  console.log(JSON.stringify({ apply: APPLY, batches: rows.length, unitsRetired: units, negativeUnitsZeroed: negUnits, valueAtSell: Math.round(value), topProducts: top }, null, 1))
  if (APPLY && rows.length) {
    await FinishedGoodsLedger.insertMany(rows)
    console.log('applied')
  }
  await mongoose.disconnect()
})().catch(e => { console.error(e); process.exit(1) })
