import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import DemandWeek from './models/DemandWeek'
import Challan from './models/Challan'
import { as } from './test/http'
import { demandTrend } from './services/plannerDemandTrend'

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
  expect(r[6]).toEqual({ start: '2026-10-07', end: '2026-10-13', units: 100, kg: 50, unsizedUnits: 0, partial: false, byChannel: [{ key: 'C', label: 'C', units: 100, kg: 50 }], shipped: { units: 0, kg: 0, unsizedUnits: 0, byChannel: [] }, shippedByDue: { units: 0, kg: 0, unsizedUnits: 0, byChannel: [{ key: 'C', label: 'C', units: 0, kg: 0 }] } })
  expect(r[7]).toMatchObject({ start: '2026-10-14', units: 50, kg: 20, unsizedUnits: 10, partial: true })
  expect(await DemandWeek.countDocuments({ orgId: ORG })).toBe(8)

  // A late change to a past window: kept as stored for a day, counted again after.
  await PoDraft.updateOne({ orgId: ORG, poNumber: 'P1' }, { $set: { 'lines.0.qty': 300 } })
  expect((await demandTrend(ORG, '2026-10-14', new Date(NOW.getTime() + 60 * 60 * 1000)))[6].units).toBe(100)
  expect((await demandTrend(ORG, '2026-10-14', new Date(NOW.getTime() + 25 * 60 * 60 * 1000)))[6].units).toBe(300)
})

test('demand trend: dispatched counts challans by the day they left, with kg and channel, apart from what was ordered', async () => {
  await connectDB()
  const O = 'planner-trend-ship'
  await ClientSkuMapping.create({ orgId: O, clientGstin: '29ABCDE1234F1Z5', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await ClientSkuMapping.create({ orgId: O, clientGstin: '36ABCDE1234F1Z5', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: O, clientName: 'FirstClub Bangalore', clientGstin: '29ABCDE1234F1Z5', status: 'review', createdBy: 's', poNumber: 'D1', dispatchTargetDate: new Date('2026-10-09T07:30:00Z'), lines: [{ clientSku: 'A', qty: 100, packSizeGrams: 500 }] })
  const ship = (gstin: string, at: string, sku: string, units: number, status = 'dispatched') =>
    Challan.create({ orgId: O, clientGstin: gstin, poNumbers: ['D1'], status, createdBy: 's', dispatchedAt: new Date(at), lines: [{ clientSku: sku, dispatchedUnits: units }] } as any)
  await ship('29ABCDE1234F1Z5', '2026-10-08T09:00:00Z', 'A', 30)     // the window ending 13 Oct
  await ship('36ABCDE1234F1Z5', '2026-10-15T09:00:00Z', 'A', 40)     // same company, the open window: a late shipment lands where it left
  await ship('29ABCDE1234F1Z5', '2026-10-15T10:00:00Z', 'NOPE', 5)   // no SKU mapping: counted in units, not in kg
  await ship('29ABCDE1234F1Z5', '2026-10-15T11:00:00Z', 'A', 999, 'draft')   // not dispatched: left out
  const r = await demandTrend(O, '2026-10-14', NOW)
  expect(r[6].units).toBe(100)
  expect(r[6].shipped.units).toBe(30)
  expect(r[6].shipped.kg).toBe(15)
  expect(r[7].shipped).toMatchObject({ units: 45, kg: 20, unsizedUnits: 5 })
  expect(r[7].shipped.byChannel.map(c => c.key)).toEqual(['ABCDE1234F'])
  expect(r[7].units).toBe(0)
  // A window stored before dispatch numbers existed is counted again, not read back as zero.
  await DemandWeek.updateOne({ orgId: O, start: '2026-10-07' }, { $unset: { shipped: 1 }, $set: { computedAt: NOW } })
  await ship('29ABCDE1234F1Z5', '2026-10-09T09:00:00Z', 'A', 10)
  expect((await demandTrend(O, '2026-10-14', NOW))[6].shipped.units).toBe(40)
})

test('demand trend: by PO due date, a late shipment counts in the week its PO was due, never above what was ordered', async () => {
  await connectDB()
  const O = 'planner-trend-due'
  await ClientSkuMapping.create({ orgId: O, clientGstin: '29ABCDE1234F1Z5', clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: O, clientName: 'FirstClub', clientGstin: '29ABCDE1234F1Z5', status: 'review', createdBy: 's', poNumber: 'D', dispatchTargetDate: new Date('2026-10-09T07:30:00Z'), lines: [{ clientSku: 'A', qty: 100, packSizeGrams: 500 }] })
  await Challan.create({ orgId: O, clientGstin: '29ABCDE1234F1Z5', poNumbers: ['D'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 80 }] } as any)
  const r = await demandTrend(O, '2026-10-14', NOW)
  // Left in the open week; due in the week before.
  expect([r[6].shipped.units, r[7].shipped.units]).toEqual([0, 80])
  expect([r[6].shippedByDue.units, r[7].shippedByDue.units]).toEqual([80, 0])
  expect(r[6].shippedByDue.kg).toBe(40)
  expect(r[6].shippedByDue.byChannel.map(c => c.units)).toEqual([80])
})

test('demand trend route: editors only, needs a start', async () => {
  await connectDB()
  expect((await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).get('/api/planner/demand-trend?start=2026-10-14')).status).toBe(403)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/demand-trend')).status).toBe(400)
})
