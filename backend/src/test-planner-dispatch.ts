import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import Challan from './models/Challan'
import { as } from './test/http'
import { dispatchOrders } from './services/plannerDispatch'
import { closePos } from './services/openPoBook'

const NOW = new Date('2026-10-16T06:00:00Z')   // Fri 16 Oct; window starts Wed 14
const GSTIN = '29ABCDE1234F1Z5'

test('dispatch orders: every order due in the window, including one already shipped in full', async () => {
  await connectDB()
  const ORG = 'planner-dispatch'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const po = (n: string, due: string, qty: number) => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date(`${due}T07:30:00Z`), lines: [{ clientSku: 'A', qty, packSizeGrams: 500 }] })
  await po('FULL', '2026-10-19', 100)    // shipped in full before its date: the grid's open orders drop this
  await po('PART', '2026-10-20', 200)
  await po('OUTSIDE', '2026-10-28', 999)   // after the window
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'completed', createdBy: 's', poNumber: 'DONE', dispatchTargetDate: new Date('2026-10-18T07:30:00Z'), lines: [{ clientSku: 'A', qty: 70, packSizeGrams: 500 }] })
  const ship = (n: string, units: number) => Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: [n], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: units }] } as any)
  await ship('FULL', 100)
  await ship('PART', 50)

  const rows = await dispatchOrders(ORG, '2026-10-14', NOW)
  expect(rows.map(r => r.ourSku)).toEqual(['MS-A'])
  const orders = [...rows[0].orders].sort((a, b) => a.target.localeCompare(b.target))
  // A closed PO is still ordered, but nothing more is owed on it.
  expect(orders.map(o => [o.target, o.ordered, o.shipped, o.owed])).toEqual([['2026-10-18', 70, 0, 0], ['2026-10-19', 100, 100, 0], ['2026-10-20', 200, 50, 150]])
  expect(orders[1].poNumbers).toEqual(['FULL'])
  expect(orders[1].channelKey).toBe('ABCDE1234F')
  expect(orders[1].channel).toBe('FirstClub')
})

test('dispatch orders: dates never stop an order counting; only shipping or a person closing the PO does', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-late'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const late = (n: string, qty: number, expiry?: string) => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date('2026-10-14T07:30:00Z'), ...(expiry ? { poExpiryDate: new Date(`${expiry}T07:30:00Z`) } : {}), lines: [{ clientSku: 'A', qty, packSizeGrams: 500 }] })
  await late('NOEXP', 100)                  // past its ship date, no expiry
  await late('EXPIRED', 200, '2026-10-15')  // past its expiry
  const owed = async () => (await dispatchOrders(ORG, '2026-10-14', NOW))[0].orders.map(o => o.owed).sort((a, b) => a - b)
  expect(await owed()).toEqual([100, 200])
  await closePos(ORG, 'u1', [{ poNumber: 'EXPIRED', clientGstin: GSTIN }], 'Will not fulfill')
  expect(await owed()).toEqual([0, 100])
})

test('dispatch orders route: editors only, needs a start', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-route'
  expect((await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).get('/api/planner/dispatch-orders?start=2026-10-14')).status).toBe(403)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/dispatch-orders')).status).toBe(400)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/dispatch-orders?start=2026-10-14')).status).toBe(200)
})
