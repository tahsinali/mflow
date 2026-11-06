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
  expect(r[6]).toEqual({ start: '2026-10-07', end: '2026-10-13', units: 100, kg: 50, unsizedUnits: 0, partial: false, byChannel: [{ key: 'C', label: 'C', units: 100, kg: 50 }], shippedByDue: { units: 0, kg: 0, unsizedUnits: 0, byChannel: [{ key: 'C', label: 'C', units: 0, kg: 0 }] } })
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
