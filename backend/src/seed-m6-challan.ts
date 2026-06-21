import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'

// Dev seed: packed jobs ready for the M6 challan flow (run: `npm run seed:m6`). Idempotent —
// re-deletes its own shortIds first. All rows isTest:true → clear via the admin "Purge test data".
// Mix is intentional: same-client priced jobs, one partial-pack, one unpriced (inline-price
// fallback), and a different-client/state job (cross-client lock + IGST invoice).
const ORG = 'millstory-bangalore'

async function seed() {
  await connectDB()
  const now = Date.now()
  const base = {
    orgId: ORG, productCategory: 'flour', unit: 'kg', status: 'completed' as const,
    dispatchState: 'not_dispatched' as const, packForm: 'pouch' as const,
    deliveryDeadline: new Date(now + 3 * 24 * 60 * 60 * 1000),
    createdBy: 'seed-m6', isTest: true,
  }

  const rows = [
    // FirstClub — Karnataka GSTIN (29 → intra-state with org 29… → CGST+SGST). Priced.
    { ...base, shortId: 'SH-91', product: 'Sharbati Atta 1kg', grainVariety: 'sharbati',
      clientName: 'FirstClub', clientGstin: '29ABCDE1234F1Z5', clientSku: 'FC-SHA-1KG', batchCode: 'B-SHA-0620',
      packSizeGrams: 1000, targetUnits: 500, packedUnits: 500, cartonCount: 50, packedTotalKg: 500,
      unitSellPrice: 62, hsn: '1101', gstRate: 5, coo: 'India' },
    { ...base, shortId: 'SH-92', product: 'Multigrain Atta 1kg', grainVariety: 'multigrain',
      clientName: 'FirstClub', clientGstin: '29ABCDE1234F1Z5', clientSku: 'FC-MG-1KG', batchCode: 'B-MG-0620',
      packSizeGrams: 1000, targetUnits: 300, packedUnits: 280, cartonCount: 28, packedTotalKg: 280,
      unitSellPrice: 95, hsn: '1101', gstRate: 5, coo: 'India' },
    // FirstClub — UNPRICED (tests the inline price fallback / pricing_missing block).
    { ...base, shortId: 'SH-93', product: 'Besan 500g', grainVariety: 'besan',
      clientName: 'FirstClub', clientGstin: '29ABCDE1234F1Z5', clientSku: 'FC-BES-500', batchCode: 'B-BES-0620',
      packSizeGrams: 500, targetUnits: 400, packedUnits: 400, cartonCount: 20, packedTotalKg: 200 },
    // Different client + state (07 → inter-state → IGST). Shows the single-client lock in the picker.
    { ...base, shortId: 'BG-1', product: 'Sooji 1kg', grainVariety: 'sooji',
      clientName: 'Blinkit Gourmet', clientGstin: '07ZYXVU9876W1Z2', clientSku: 'BG-SOO-1KG', batchCode: 'B-SOO-0620',
      packSizeGrams: 1000, targetUnits: 200, packedUnits: 200, cartonCount: 20, packedTotalKg: 200,
      unitSellPrice: 48, hsn: '1103', gstRate: 5, coo: 'India' },
  ]

  await ProductionJob.deleteMany({ orgId: ORG, shortId: { $in: rows.map(r => r.shortId) }, isTest: true })
  // qty (kg) is required on the model; mirror the packed weight.
  const created = await ProductionJob.insertMany(rows.map(r => ({ ...r, qty: r.packedTotalKg })))
  console.log(`Seeded ${created.length} packed jobs ready for dispatch:`)
  created.forEach(j => console.log(`  ${j.get('shortId')} · ${j.get('product')} · ${j.get('clientName')} · ${j.get('packedUnits')} units${j.get('unitSellPrice') == null ? ' · UNPRICED' : ''}`))
  process.exit(0)
}

seed()
