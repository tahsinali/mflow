import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import Challan from './models/Challan'
import { as } from './test/http'
import { dispatchOrders } from './services/plannerDispatch'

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
  const ship = (n: string, units: number) => Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: [n], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: units }] } as any)
  await ship('FULL', 100)
  await ship('PART', 50)

  const rows = await dispatchOrders(ORG, '2026-10-14', NOW)
  expect(rows.map(r => r.ourSku)).toEqual(['MS-A'])
  const orders = [...rows[0].orders].sort((a, b) => a.target.localeCompare(b.target))
  expect(orders.map(o => [o.target, o.ordered, o.shipped])).toEqual([['2026-10-19', 100, 100], ['2026-10-20', 200, 50]])
  expect(orders[0].poNumbers).toEqual(['FULL'])
  expect(orders[0].channelKey).toBe('ABCDE1234F')
  expect(orders[0].channel).toBe('FirstClub')
})

test('dispatch orders route: editors only, needs a start', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-route'
  expect((await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).get('/api/planner/dispatch-orders?start=2026-10-14')).status).toBe(403)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/dispatch-orders')).status).toBe(400)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/dispatch-orders?start=2026-10-14')).status).toBe(200)
})
