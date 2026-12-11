import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import DemandWeek from './models/DemandWeek'
import Challan from './models/Challan'
import { as } from './test/http'
import { demandTrend, demandTrendRange, trendWindows } from './services/plannerDemandTrend'
import { windowOrders } from './services/plannerDemand'

const ORG = 'planner-trend'
const NOW = new Date('2026-10-16T06:00:00Z')   // Fri 16 Oct; window starts Wed 14

test('demand trend: 8 windows of units + kg ordered, stored; a past window is not recounted within a day', async () => {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G', clientSku: 'U', ourSku: null, productLabel: 'Unknown', status: 'pending' })
  const po = (n: string, due: string, lines: any[], status: 'review' | 'expired' = 'review') => PoDraft.create({ orgId: ORG, clientName: 'C', clientGstin: 'G', status, createdBy: 's', poNumber: n, dispatchTargetDate: new Date(`${due}T07:30:00Z`), lines })
  await po('P1', '2026-10-09', [{ clientSku: 'A', qty: 100, packSizeGrams: 500 }], 'expired')   // last window, never shipped: still demand
  await po('P2', '2026-10-15', [{ clientSku: 'A', qty: 40, packSizeGrams: 500 }, { clientSku: 'U', qty: 10 }])
  const r = await demandTrend(ORG, '2026-10-14', NOW)
  expect(r).toHaveLength(8)
  expect(r[0].start).toBe('2026-08-26')
  expect(r[6]).toEqual({ start: '2026-10-07', end: '2026-10-13', units: 100, kg: 50, unsizedUnits: 0, rs: 0, unpricedUnits: 100, partial: false, byChannel: [{ key: 'C', label: 'C', units: 100, kg: 50, rs: 0 }], shippedByDue: { units: 0, kg: 0, unsizedUnits: 0, rs: 0, unpricedUnits: 0, byChannel: [{ key: 'C', label: 'C', units: 0, kg: 0, rs: 0 }] } })
  expect(r[7]).toMatchObject({ start: '2026-10-14', units: 50, kg: 20, unsizedUnits: 10, partial: true })
  expect(await DemandWeek.countDocuments({ orgId: ORG })).toBe(8)

  // A late change to a past window: kept as stored for a day, counted again after.
  await PoDraft.updateOne({ orgId: ORG, poNumber: 'P1' }, { $set: { 'lines.0.qty': 300 } })
  expect((await demandTrend(ORG, '2026-10-14', new Date(NOW.getTime() + 60 * 60 * 1000)))[6].units).toBe(100)
  expect((await demandTrend(ORG, '2026-10-14', new Date(NOW.getTime() + 25 * 60 * 60 * 1000)))[6].units).toBe(300)
})

test('demand trend: a late shipment counts in the week its PO was due, never above what was ordered', async () => {
  await connectDB()
  const O = 'planner-trend-due'
  await ClientSkuMapping.create({ orgId: O, clientGstin: '29ABCDE1234F1Z5', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: O, clientName: 'FirstClub', clientGstin: '29ABCDE1234F1Z5', status: 'review', createdBy: 's', poNumber: 'D', dispatchTargetDate: new Date('2026-10-09T07:30:00Z'), lines: [{ clientSku: 'A', qty: 100, packSizeGrams: 500 }] })
  await Challan.create({ orgId: O, clientGstin: '29ABCDE1234F1Z5', poNumbers: ['D'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 80 }] } as any)
  const r = await demandTrend(O, '2026-10-14', NOW)
  // Left in the open week; due in the week before.
  expect([r[6].shippedByDue.units, r[7].shippedByDue.units]).toEqual([80, 0])
  expect(r[6].shippedByDue.kg).toBe(40)
  expect(r[6].shippedByDue.byChannel.map(c => c.units)).toEqual([80])
})

test('demand trend route: editors only, needs a start', async () => {
  await connectDB()
  expect((await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).get('/api/planner/demand-trend?start=2026-10-14')).status).toBe(403)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/demand-trend')).status).toBe(400)
})

test('demand range windows: N days ending today, back to back; MTD = 1st to today\'s day, clamped to short months', () => {
  const w15 = trendWindows('15', '2026-12-11')
  expect(w15).toHaveLength(8)
  expect(w15[7]).toEqual({ from: '2026-11-27', to: '2026-12-11' })
  expect(w15[6]).toEqual({ from: '2026-11-12', to: '2026-11-26' })
  expect(trendWindows('7', '2026-12-11')[7]).toEqual({ from: '2026-12-05', to: '2026-12-11' })
  const mtd = trendWindows('mtd', '2026-03-31')
  expect(mtd[7]).toEqual({ from: '2026-03-01', to: '2026-03-31' })
  expect(mtd[6]).toEqual({ from: '2026-02-01', to: '2026-02-28' })   // LMTD clamps to February
  expect(mtd[0]).toEqual({ from: '2025-08-01', to: '2025-08-31' })
})

test('demand trend over a range: 15-day windows counted and stored apart from the 7-day ones', async () => {
  await connectDB()
  const org = 'planner-trend-range'
  await ClientSkuMapping.create({ orgId: org, clientGstin: 'G', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: org, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: 'R1', dispatchTargetDate: new Date('2026-10-03T07:30:00Z'), lines: [{ clientSku: 'A', qty: 20, packSizeGrams: 500 }] })
  const r = await demandTrendRange(org, '15', NOW)   // today 16 Oct: last window 2–16 Oct
  expect(r[7]).toMatchObject({ start: '2026-10-02', end: '2026-10-16', units: 20, kg: 10, partial: false })
  expect(r[6]).toMatchObject({ start: '2026-09-17', end: '2026-10-01', units: 0 })
  expect(await DemandWeek.countDocuments({ orgId: org, start: '2026-10-02~2026-10-16' })).toBe(1)
  expect((await demandTrendRange(org, 'mtd', NOW))[7]).toMatchObject({ start: '2026-10-01', end: '2026-10-16', units: 20 })
})

test('demand ₹: at PO line prices, plant manager only — other roles never receive it (trend and progress)', async () => {
  await connectDB()
  const org = 'planner-trend-rs'
  await ClientSkuMapping.create({ orgId: org, clientGstin: 'G', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await ClientSkuMapping.create({ orgId: org, clientGstin: 'G', clientSku: 'B', ourSku: 'MS-B', productLabel: 'B', packSizeGrams: 200, status: 'confirmed' })
  await PoDraft.create({ orgId: org, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: 'RS1', dispatchTargetDate: new Date('2026-10-15T07:30:00Z'),
    lines: [{ clientSku: 'A', qty: 10, unitPrice: 55, packSizeGrams: 500 }, { clientSku: 'B', qty: 4, packSizeGrams: 200 }] })
  const r = await demandTrendRange(org, '7', NOW)
  expect(r[7]).toMatchObject({ units: 14, rs: 550, unpricedUnits: 4 })
  expect(r[7].byChannel[0].rs).toBe(550)

  const pm = await as({ roles: ['plant_manager'], orgId: org, uid: 'pm' }).get('/api/planner/demand-trend?start=2026-10-14')
  expect(pm.body[7].rs).toBe(550)
  const ops = await as({ roles: ['ops_manager'], orgId: org, uid: 'o' }).get('/api/planner/demand-trend?start=2026-10-14')
  expect(ops.status).toBe(200)
  expect(JSON.stringify(ops.body)).not.toMatch(/"rs"|unpriced/)

  const pmProg = await as({ roles: ['plant_manager'], orgId: org, uid: 'pm' }).get('/api/planner/progress?from=2026-10-10&to=2026-10-16')
  expect(pmProg.body.runs[0].items.find((i: any) => i.ourSku === 'MS-A').orderedValue).toBe(550)
  const opsProg = await as({ roles: ['ops_manager'], orgId: org, uid: 'o' }).get('/api/planner/progress?from=2026-10-10&to=2026-10-16')
  expect(opsProg.status).toBe(200)
  expect(JSON.stringify(opsProg.body)).not.toMatch(/orderedValue|unpriced/)
})

test('demand ₹ is opt-in: orders carry no ₹ unless asked, and the grid / Dispatch never send it (even to a plant manager)', async () => {
  await connectDB()
  const org = 'planner-trend-rs-optin'
  await ClientSkuMapping.create({ orgId: org, clientGstin: 'G', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: org, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: 'OI1', dispatchTargetDate: new Date('2026-10-15T07:30:00Z'),
    lines: [{ clientSku: 'A', qty: 10, unitPrice: 55, packSizeGrams: 500 }] })
  const plain = await windowOrders(org, 'Asia/Kolkata', '2026-10-10', '2026-10-20')
  expect(JSON.stringify(plain.rows)).not.toMatch(/orderedValue|dispatchedValue|unpricedUnits/)
  const valued = await windowOrders(org, 'Asia/Kolkata', '2026-10-10', '2026-10-20', true)
  expect(valued.rows[0].sos[0].orderedValue).toBe(550)

  const pm = as({ roles: ['plant_manager'], orgId: org, uid: 'pm' })
  for (const url of ['/api/planner?start=2026-10-14', '/api/planner/dispatch-orders?start=2026-10-14&outside=1']) {
    const r = await pm.get(url)
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).not.toMatch(/orderedValue|dispatchedValue|unpricedUnits|"unpriced"/)
  }
})
