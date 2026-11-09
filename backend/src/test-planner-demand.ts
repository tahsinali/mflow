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

test('open demand keeps a PO past our target until its own expiry; a closed PO never counts', async () => {
  const { connectDB } = await import('./db')
  const PoDraftM = (await import('./models/PoDraft')).default
  const Map_ = (await import('./models/ClientSkuMapping')).default
  const Closeout = (await import('./models/PoCloseout')).default
  const { openDemand } = await import('./services/plannerDemand')
  await connectDB()
  const O = 'planner-overdue', now = new Date('2026-10-18T06:00:00Z')   // 18 Oct IST
  await Map_.create({ orgId: O, clientGstin: 'G', clientSku: 'S', ourSku: 'MS-X', productLabel: 'X', status: 'confirmed' })
  const po = (n: string, target: string, expiry: string | null) => PoDraftM.create({ orgId: O, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date(`${target}T07:30:00Z`), ...(expiry ? { poExpiryDate: new Date(`${expiry}T07:30:00Z`) } : {}), lines: [{ clientSku: 'S', qty: 10 }] })
  await po('LATE-OK', '2026-10-16', '2026-10-21')    // past our target, PO still valid → planned
  await po('LAPSED', '2026-10-15', '2026-10-17')     // past its expiry → not planned
  await po('NOEXP', '2026-10-16', null)              // no expiry: drops at its target, as before
  await po('CLOSED', '2026-10-25', '2026-10-30')
  await Closeout.create({ orgId: O, poNumber: 'CLOSED', clientGstin: 'G', closeReason: 'all_dispatched', closedAt: now })
  const rows = await openDemand(O, 'Asia/Kolkata', now)
  const sos = rows.flatMap(r => r.sos)
  expect(sos.map(s => [s.poNumbers[0], s.target, s.expiresOn])).toEqual([['LATE-OK', '2026-10-16', '2026-10-21']])
})

test('fill engine: an overdue order is filled first and dispatched the day it is filled', async () => {
  const { fillFromRhythm } = await import('./services/plannerRhythm')
  const fam = { id: 'F', name: 'F', teamId: null, steps: [], filling: 'hand' as const, rates: { stickering: 500, batch_coding: 800, grinding: 200, mixing: 200, making: 20, hand_filling: 100 }, buyers: { raw: null, pack: null }, sort: 0 }
  const r = fillFromRhythm({
    dates: ['2026-10-18', '2026-10-19'], families: [fam],
    settings: { ffs: { rates: [], changeoverHours: 0 }, small: { rates: [], dailyMax: 0 }, buffer: { teamId: null, weekday: 2, hours: 0 }, workdayHours: 8 },
    products: [{ ourSku: 'A', familyId: 'F', packSizeGrams: 500, onRolls: false }, { ourSku: 'B', familyId: 'F', packSizeGrams: 500, onRolls: false }],
    slots: [{ id: 's', weekday: 0, kind: 'work', familyId: 'F', step: 'filling_casing', how: 'hand', task: null, assignees: ['u'], hours: 1 }],   // Sun 18: 100 packs
    demand: [{ ourSku: 'A', soKey: 'new', target: '2026-10-19', units: 100 }, { ourSku: 'B', soKey: 'late', target: '2026-10-20', units: 100, overdue: '2026-10-16' }],
  })
  expect(r.cells.filter(c => c.step === 'filling_casing')).toEqual([expect.objectContaining({ ourSku: 'B', date: '2026-10-18', plannedUnits: 100 })])
  expect(r.cells.find(c => c.step === 'dispatch')).toMatchObject({ ourSku: 'B', date: '2026-10-18' })
})
