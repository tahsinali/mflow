import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import { as, makeRawMaterial, makeMaterialPo, makeOrg } from './test/http'

// HACCP incoming-goods flow for grain: receiving a raw PO creates a QUARANTINED lot (NOT yet on-hand);
// a recorded inspection (moisture reading) releases it into available stock, or rejects it.

let orgId: string
const mgr = () => as({ roles: ['inventory_manager'], orgId })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function receive(qty: number) {
  const mat = await makeRawMaterial(orgId, { name: 'Wheat', varietyKey: 'wheat', category: 'grain' })
  const po = await makeMaterialPo(orgId, { kind: 'raw', status: 'approved', lines: [{ materialId: mat._id, qtyOrdered: 100 }] })
  const res = await mgr().post(`/api/raw-materials/po/${po._id}/receive`).send({ received: [{ index: 0, qty, cost: 20 }], receiptPhotos: ['https://storage.googleapis.com/receipt.jpg'] })
  expect(res.status).toBe(200)
  const lot = await GrainLot.findOne({ orgId, rawMaterialId: mat._id })
  return { mat, lot: lot! }
}

const onHandOf = async (matId: string) =>
  (await mgr().get('/api/raw-materials?category=grain')).body.items.find((i: { _id: string }) => i._id === String(matId)).onHand

test('PO receive creates a QUARANTINED lot that is NOT yet on-hand', async () => {
  const { mat, lot } = await receive(60)
  expect(lot.get('status')).toBe('quarantined')
  expect(lot.get('qtyReceived')).toBe(60)
  expect(await onHandOf(String(mat._id))).toBe(0) // not available until inspected
})

test('inspection PASS records the reading + inspector and releases into stock', async () => {
  const { mat, lot } = await receive(60)
  const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`).send({ decision: 'release', qc: { moisture: 11.5, foreignMatter: 0.3 } })
  expect(res.status).toBe(200)
  const fresh = await GrainLot.findById(lot._id).lean() as any
  expect(fresh.status).toBe('open')
  expect(fresh.qc.moisture).toBe(11.5)
  expect(fresh.qc.result).toBe('pass')
  expect(fresh.inspectedBy).toBeTruthy()
  expect(fresh.inspectedAt).toBeTruthy()
  expect(await onHandOf(String(mat._id))).toBe(60) // now available
})

test('inspection FAIL closes the lot and it never becomes on-hand', async () => {
  const { mat, lot } = await receive(60)
  const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`).send({ decision: 'reject', qc: { moisture: 18 } })
  expect(res.status).toBe(200)
  const fresh = await GrainLot.findById(lot._id).lean() as any
  expect(fresh.status).toBe('closed')
  expect(fresh.qc.moisture).toBe(18)
  expect(await onHandOf(String(mat._id))).toBe(0)
})
