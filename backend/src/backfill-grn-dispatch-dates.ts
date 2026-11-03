import 'dotenv/config'
import mongoose from 'mongoose'
import Challan from './models/Challan'
import { invoiceDateForGrnDispatch, redateGrnDispatch } from './services/grnDispatchDate'

// One-off (2026-11-03): date every GRN-recorded dispatch (GRNDISP-*) by its invoice date instead of the day its GRN
// reached MFlow — the rule services/grnDispatchDate now applies going forward. Moves revenue between MIS months.
//   MONGODB_DB=mflow npx ts-node src/backfill-grn-dispatch-dates.ts            # dry run: what would move
//   MONGODB_DB=mflow npx ts-node src/backfill-grn-dispatch-dates.ts --apply
const ORG = process.env.ORG ?? 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')
const istDay = (d: Date) => new Date(+new Date(d) + 5.5 * 3600e3).toISOString().slice(0, 10)

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB })
  const chs = await Challan.find({ orgId: ORG, challanNo: /^GRNDISP-/ }).select('challanNo externalInvoiceNo clientGstin clientName poNumbers dispatchedAt lines').lean() as any[]
  const moves = new Map<string, { n: number; value: number }>()
  let same = 0, noDate = 0, moved = 0
  for (const c of chs) {
    const day = await invoiceDateForGrnDispatch(ORG, c)
    if (!day) { noDate++; continue }
    const was = c.dispatchedAt ? istDay(c.dispatchedAt) : null
    if (was === day) { same++; continue }
    const value = (c.lines ?? []).reduce((s: number, l: any) => s + (Number(l.dispatchedUnits) || 0) * (Number(l.unitSellPrice) || 0), 0)
    const k = `${was?.slice(0, 7)} → ${day.slice(0, 7)}`
    const m = moves.get(k) ?? { n: 0, value: 0 }; m.n++; m.value += value; moves.set(k, m)
    if (!APPLY) console.log(`  ${c.externalInvoiceNo ?? c.challanNo}  ${(c.clientName ?? '').slice(0, 12)}  ${was} → ${day}  ₹${Math.round(value)}`)
    else if (await redateGrnDispatch(ORG, c._id)) moved++
  }
  console.log(`\nGRN-recorded dispatches: ${chs.length} · already on invoice date: ${same} · no invoice date found: ${noDate}`)
  console.log('Month moves (₹ before GST):')
  for (const [k, v] of [...moves].sort()) console.log(`  ${k}  ${v.n} dispatches  ₹${(v.value / 1e5).toFixed(2)}L`)
  console.log(APPLY ? `Re-dated: ${moved}` : 'Dry run — nothing written. Re-run with --apply.')
  await mongoose.disconnect()
}
main().catch(async e => { console.error(e); await mongoose.disconnect(); process.exit(1) })
