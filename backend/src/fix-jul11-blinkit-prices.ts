// One-off (2026-11-03, Tahsin): the 11 Jul Blinkit intermediate POs had the PACK price typed as ₹/kg
// (Cumin 0.1 kg "@ ₹39" = ₹39 for 100 g, i.e. ₹390/kg). Corrects line price, the lot cost the receipt
// minted (lots link by poId — these POs carry no receipts[]), and restates the payable amount the same
// way the price-correction route does (refreshPayableAmountForPo). Settled status untouched.
// Kasuri Methi + Sesame: pack size unclear → Claude's wholesale estimate (Tahsin approved).
// Dry run by default; --apply writes.
import 'dotenv/config'
import mongoose from 'mongoose'
import MaterialPO from './models/MaterialPO'
import GrainLot from './models/GrainLot'
import AccountEntry from './models/AccountEntry'
import { refreshPayableAmountForPo } from './services/accountEntries'

const ORG = 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')
const FIX: Record<string, number> = {
  'IM-1783772943023': 390,  // Cumin Whole      0.1 kg @ ₹39 pack
  'IM-1783773247761': 200,  // Dried Coriander  0.1 kg @ ₹20 pack
  'IM-1783773337745': 940,  // Dried Mango      0.1 kg @ ₹94 pack
  'IM-1783773390785': 130,  // Dried Mint       0.1 kg @ ₹13 pack
  'IM-1783773494698': 350,  // Kala Jeera       0.1 kg @ ₹35 pack
  'IM-1783773587193': 250,  // Kasuri Methi     estimate
  'IM-1783773717216': 180,  // Sesame Seeds     estimate
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: 'mflow' })
  for (const [poNumber, price] of Object.entries(FIX)) {
    const po = await MaterialPO.findOne({ orgId: ORG, poNumber, kind: 'intermediate' })
    if (!po) { console.log(`SKIP ${poNumber}: not found`); continue }
    const lines = po.get('lines') as any[]
    if (lines.length !== 1) { console.log(`SKIP ${poNumber}: ${lines.length} lines`); continue }
    const pay = await AccountEntry.findOne({ orgId: ORG, 'source.kind': 'material_po', 'source.id': po._id }).lean() as any
    const lots = await GrainLot.find({ orgId: ORG, poId: po._id }).select('lotId unitCost').lean() as any[]
    console.log(`${poNumber}  line ₹${lines[0].unitCost} → ₹${price}/kg · lots ${lots.map(l => `${l.lotId}@${l.unitCost}`).join(',')} · payable ₹${pay?.amount} (${pay?.status})`)
    if (!APPLY) continue
    lines[0].unitCost = price
    po.markModified('lines')
    await po.save()
    await GrainLot.updateMany({ orgId: ORG, poId: po._id }, { $set: { unitCost: price } })
    const amount = await refreshPayableAmountForPo(ORG, po)
    console.log(`   → payable now ₹${amount}`)
  }
  console.log(APPLY ? 'Applied.' : 'Dry run — re-run with --apply')
  await mongoose.disconnect()
}
main().catch(async e => { console.error(e); await mongoose.disconnect(); process.exit(1) })
