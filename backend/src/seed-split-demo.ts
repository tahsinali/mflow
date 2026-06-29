import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { DEMO_ORG, seedDemoOrg, ensureDemoUser } from './demo/seedDemo'

// Browser-test fixture for the 7b dispatch split. Seeds the DEMO org (isolated from prod) with two
// packed, dispatch-ready jobs that carry multi-PO sourceAllocations — exactly the state where the
// Create-Challan page shows "Split into N warehouse challans". Idempotent: clears prior fixtures first.
// Run:    npx ts-node src/seed-split-demo.ts
// Remove: npx ts-node src/seed-split-demo.ts --clean
const NOICE = '29AAPCM0407K1Z7'
const SHORT_IDS = ['SPLIT-SH', 'SPLIT-SATTU']

async function main() {
  await connectDB()
  await seedDemoOrg()
  // Best-effort: the demo user usually already exists from a prior `npm run seed:demo`. If local ADC
  // has expired this throws invalid_grant — the Mongo fixture below still seeds; refresh ADC to log in.
  try { await ensureDemoUser() } catch (e: any) { console.warn('ensureDemoUser skipped:', e?.message ?? e) }

  await ProductionJob.deleteMany({ orgId: DEMO_ORG, shortId: { $in: SHORT_IDS } })
  if (process.argv.includes('--clean')) {
    console.log('Removed split-test fixtures from the demo org.')
    return
  }

  const base: Record<string, unknown> = {
    orgId: DEMO_ORG, productCategory: 'flour', unit: 'kg', status: 'completed',
    clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED', clientGstin: NOICE,
    deliveryDeadline: new Date(Date.now() + 2 * 86400_000), coo: 'India', createdBy: 'seed-split',
    isTest: false,
  }

  await ProductionJob.create(({
    ...base, shortId: 'SPLIT-SH', product: 'Sharbati Atta 1kg', clientSku: 'SH-1KG', qty: 160,
    packSizeGrams: 1000, targetUnits: 160, packedUnits: 160, packedTotalKg: 160, cartonCount: 16,
    batchCode: 'SH-2406', unitSellPrice: 70, hsn: '1101', gstRate: 5,
    sourceAllocations: [
      { poNumber: 'PO-SA', clientGstin: NOICE, units: 100 }, // warehouse A
      { poNumber: 'PO-SB', clientGstin: NOICE, units: 60 },  // warehouse B
    ],
  }) as any)

  await ProductionJob.create(({
    ...base, shortId: 'SPLIT-SATTU', product: 'Sattu 500g', clientSku: 'SATTU-500G', qty: 40,
    packSizeGrams: 500, targetUnits: 80, packedUnits: 80, packedTotalKg: 40, cartonCount: 8,
    batchCode: 'ST-2406', unitSellPrice: 45, hsn: '1106', gstRate: 5,
    sourceAllocations: [
      { poNumber: 'PO-SA', clientGstin: NOICE, units: 50 },
      { poNumber: 'PO-SB', clientGstin: NOICE, units: 30 },
    ],
  }) as any)

  console.log('Seeded 2 dispatch-ready multi-PO jobs in the demo org (SPLIT-SH, SPLIT-SATTU).')
  console.log('Log in at http://localhost:5173 as demo@millstory.in / millstory-demo')
  console.log('→ Create Challan: select both jobs → "Split into 2 warehouse challans".')
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1) })
