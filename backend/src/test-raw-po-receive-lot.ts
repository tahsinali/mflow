import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import { as, makeRawMaterial, makeMaterialPo, makeOrg } from './test/http'

// Receiving a raw-material PO from the Add/Update Stock page MUST create a grain lot (+ on-hand). This
// is the sole inwarding path now that the manual "Record inwarding" form is gone.

let orgId: string
const mgr = () => as({ roles: ['inventory_manager'], orgId })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('POST /raw-materials/po/:id/receive creates a lot and on-hand', async () => {
  const mat = await makeRawMaterial(orgId, { name: 'Wheat', varietyKey: 'wheat', category: 'grain' })
  const po = await makeMaterialPo(orgId, { kind: 'raw', status: 'approved', lines: [{ materialId: mat._id, qtyOrdered: 100 }] })

  const before = await GrainLot.countDocuments({ orgId, rawMaterialId: mat._id })
  expect(before).toBe(0)

  const res = await mgr().post(`/api/raw-materials/po/${po._id}/receive`).send({ received: [{ index: 0, qty: 60, cost: 20 }] })
  expect(res.status).toBe(200)
  expect(res.body.status).toBe('partially_received')

  const lots = await GrainLot.find({ orgId, rawMaterialId: mat._id }).lean()
  expect(lots).toHaveLength(1)
  expect(lots[0].qtyReceived).toBe(60)
  expect(lots[0].status).toBe('open')

  const list = await mgr().get('/api/raw-materials?category=grain')
  expect(list.body.items.find((i: { _id: string }) => i._id === String(mat._id)).onHand).toBe(60)
})
