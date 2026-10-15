import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlannerProduct from './models/PlannerProduct'
import { openDemand, ensurePlannerProducts, mostCommon, tidyClientName } from './services/plannerDemand'

const ORG = 'planner-demand'
const TZ = 'Asia/Kolkata'
const NOW = new Date('2026-10-15T06:00:00Z')   // 11:30 IST, Thu 15 Oct
const map = (clientGstin: string, clientSku: string, ourSku: string | null, productLabel = 'Sharbati Atta 1kg') =>
  ClientSkuMapping.create({ orgId: ORG, clientGstin, clientSku, ourSku, productLabel, packSizeGrams: 1000, status: 'confirmed' })
const draft = (extra: Record<string, any>) =>
  PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G-BLR', status: 'review', createdBy: 'seed', ...extra })

test('multi-member run: two GSTINs on one ourSku → one row, one SO, remaining summed', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-SHARBATI-1KG'); await map('G-HYD', 'S9', 'MS-SHARBATI-1KG')
  const d = await draft({
    poNumber: 'PO-1', dispatchTargetDate: new Date('2026-10-16T07:30:00Z'),
    sourcePos: [
      { poNumber: 'PO-1', clientGstin: 'G-BLR', lines: [{ clientSku: 'S1', qty: 100 }] },
      { poNumber: 'PO-2', clientGstin: 'G-HYD', lines: [{ clientSku: 'S9', qty: 50 }] },
    ],
    lines: [{ clientSku: 'S1', qty: 100, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }, { clientSku: 'S9', qty: 50, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }],
  })
  await Challan.create({ orgId: ORG, clientGstin: 'G-BLR', poNumbers: ['PO-1'], status: 'dispatched', gstMode: 'intra', createdBy: 'seed', dispatchedAt: new Date(),
    lines: [{ clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 1, gstRate: 5 }] })

  const rows = await openDemand(ORG, TZ, NOW)
  expect(rows).toHaveLength(1)
  expect(rows[0].ourSku).toBe('MS-SHARBATI-1KG')
  expect(rows[0].inCatalog).toBe(true)
  expect(rows[0].packSizeGrams).toBe(1000)
  expect(rows[0].sos).toHaveLength(1)
  expect(rows[0].sos[0]).toMatchObject({ key: String(d._id), brand: 'Blinkit', target: '2026-10-16', orderedUnits: 150, dispatchedUnits: 30, remainingUnits: 120 })
})

test('unmapped SKU → its own not-in-catalog row', async () => {
  await connectDB()
  await map('G-BLR', 'S2', null)
  await draft({ poNumber: 'PO-3', dispatchTargetDate: new Date('2026-10-17T07:30:00Z'), lines: [{ clientSku: 'S2', qty: 20, productLabel: 'Ragi 500g' }] })
  const rows = await openDemand(ORG, TZ, NOW)
  expect(rows.map(r => [r.ourSku, r.inCatalog])).toEqual([['unmapped:G-BLR:S2', false]])
})

test('buffering / completed excluded; fully dispatched lines drop out', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-A')
  await draft({ poNumber: 'PO-B', status: 'buffering', lines: [{ clientSku: 'S1', qty: 5 }] })
  await draft({ poNumber: 'PO-C', status: 'completed', lines: [{ clientSku: 'S1', qty: 5 }] })
  await draft({ poNumber: 'PO-D', status: 'created', lines: [{ clientSku: 'S1', qty: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G-BLR', poNumbers: ['PO-D'], status: 'dispatched', gstMode: 'intra', createdBy: 'seed', dispatchedAt: new Date(),
    lines: [{ clientSku: 'S1', dispatchedUnits: 5, unitSellPrice: 1, gstRate: 5 }] })
  expect(await openDemand(ORG, TZ, NOW)).toEqual([])
})

test('undated SOs are left out entirely; IST date keys', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-A'); await map('G-BLR', 'S7', 'MS-ONLY-UNDATED')
  await draft({ poNumber: 'PO-U', lines: [{ clientSku: 'S1', qty: 5 }, { clientSku: 'S7', qty: 9 }] })                 // no date
  await draft({ poNumber: 'PO-L', dispatchTargetDate: new Date('2026-10-15T18:30:00Z'), lines: [{ clientSku: 'S1', qty: 5 }] }) // = 00:00 IST 16th
  const rows = await openDemand(ORG, TZ, NOW)
  expect(rows.map(r => r.ourSku)).toEqual(['MS-A'])          // a product with only undated orders drops off
  expect(rows[0].sos.map(s => [s.target, s.remainingUnits])).toEqual([['2026-10-16', 5]])
})

test('ensurePlannerProducts creates lazily with the most common label and never overwrites', async () => {
  await connectDB()
  await map('G1', 'A', 'MS-X', 'Sharbati Atta 1kg'); await map('G2', 'B', 'MS-X', 'Sharbati Atta 1kg'); await map('G3', 'C', 'MS-X', 'Sharbati 1kg')
  const rows = [{ ourSku: 'MS-X', inCatalog: true, labels: [], packSizeGrams: 1000, sos: [] }, { ourSku: 'unmapped:G:Z', inCatalog: false, labels: [], packSizeGrams: null, sos: [] }]
  const first = await ensurePlannerProducts(ORG, rows)
  expect(first.map((p: any) => [p.ourSku, p.displayName, p.packSizeGrams])).toEqual([['MS-X', 'Sharbati Atta 1kg', 1000]])
  await PlannerProduct.updateOne({ orgId: ORG, ourSku: 'MS-X' }, { displayName: 'Edited', optionalSteps: ['mixing'] })
  const again = await ensurePlannerProducts(ORG, rows)
  expect(again[0]).toMatchObject({ displayName: 'Edited', optionalSteps: ['mixing'] })
  expect(mostCommon([null, 'b', 'a', 'b'])).toBe('b')
  expect(mostCommon([])).toBeNull()
})

test('only orders due today or later count — anything past its date is left out', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-A'); await map('G-BLR', 'S8', 'MS-ONLY-OVERDUE')
  await draft({ poNumber: 'PO-OLD', dispatchTargetDate: new Date('2026-10-14T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 7 }, { clientSku: 'S8', qty: 3 }] })   // yesterday
  await draft({ poNumber: 'PO-TODAY', dispatchTargetDate: new Date('2026-10-15T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 5 }] })                             // today
  const rows = await openDemand(ORG, TZ, NOW)
  expect(rows.map(r => r.ourSku)).toEqual(['MS-A'])
  expect(rows[0].sos.map(s => [s.target, s.remainingUnits])).toEqual([['2026-10-15', 5]])
})

test('flag-sized client names', () => {
  expect(tidyClientName('ZOMATO HYPERPURE PRIVATE LIMITED')).toBe('Zomato Hyperpure')
  expect(tidyClientName('Firstclub Technology PVT. LTD')).toBe('Firstclub')
  expect(tidyClientName('MOKSH ENTERPRISES PRIVATE LIMITED')).toBe('Moksh')
  expect(tidyClientName('BLINK COMMERCE PRIVATE LIMITED')).toBe('Blink Commerce')
})
