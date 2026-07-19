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

// Every inspection must carry photo evidence, tagged to the reading it backs.
const PHOTOS = [
  { url: 'https://storage.googleapis.com/moisture.jpg', tag: 'moisture' },
  { url: 'https://storage.googleapis.com/sample.jpg', tag: 'sample' },
]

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
  const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`).send({ decision: 'release', qc: { moisture: 11.5, foreignMatter: 0.3, photos: PHOTOS } })
  expect(res.status).toBe(200)
  const fresh = await GrainLot.findById(lot._id).lean() as any
  expect(fresh.status).toBe('open')
  expect(fresh.qc.moisture).toBe(11.5)
  expect(fresh.qc.result).toBe('pass')
  // Photos persist WITH their tags, so the trace report can caption each one.
  expect(fresh.qc.photos.map((p: any) => [p.url, p.tag])).toEqual(PHOTOS.map(p => [p.url, p.tag]))
  expect(fresh.inspectedBy).toBeTruthy()
  expect(fresh.inspectedAt).toBeTruthy()
  expect(await onHandOf(String(mat._id))).toBe(60) // now available
})

test('inspection FAIL closes the lot and it never becomes on-hand', async () => {
  const { mat, lot } = await receive(60)
  const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`).send({ decision: 'reject', qc: { moisture: 18, photos: PHOTOS } })
  expect(res.status).toBe(200)
  const fresh = await GrainLot.findById(lot._id).lean() as any
  expect(fresh.status).toBe('closed')
  expect(fresh.qc.moisture).toBe(18)
  expect(await onHandOf(String(mat._id))).toBe(0)
})

test('an inspection with NO photo is rejected — on release and on reject alike', async () => {
  const { mat, lot } = await receive(60)
  for (const decision of ['release', 'reject'] as const) {
    const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`).send({ decision, qc: { moisture: 11 } })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('inspection_photo_required')
  }
  // The lot is untouched — still quarantined, still not on-hand.
  expect((await GrainLot.findById(lot._id).lean() as any).status).toBe('quarantined')
  expect(await onHandOf(String(mat._id))).toBe(0)
})

// The trace PDF fetches photo URLs server-side, so anything that isn't our storage bucket is an SSRF
// vector. Rejected at the write path, before it can ever be persisted and later fetched.
test.each([
  ['javascript: scheme', 'javascript:alert(1)'],
  ['plain http', 'http://storage.googleapis.com/x.jpg'],
  ['attacker-controlled host', 'https://evil.example.com/x.jpg'],
  ['cloud metadata service', 'https://169.254.169.254/computeMetadata/v1/'],
  ['internal host on a pivot port', 'https://storage.googleapis.com:8080/x.jpg'],
  ['credential-confusion host', 'https://storage.googleapis.com@evil.example.com/x.jpg'],
  ['lookalike suffix', 'https://storage.googleapis.com.evil.example.com/x.jpg'],
])('photo URL rejected — %s', async (_label, url) => {
  const { lot } = await receive(60)
  const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`)
    .send({ decision: 'release', qc: { moisture: 11, photos: [{ url, tag: 'moisture' }] } })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('inspection_photo_required')
})

test('an unknown photo tag falls back to "other" rather than failing the submit', async () => {
  const { lot } = await receive(60)
  const res = await mgr().post(`/api/raw-materials/lots/${lot._id}/quarantine`)
    .send({ decision: 'release', qc: { moisture: 11, photos: [{ url: 'https://storage.googleapis.com/x.jpg', tag: 'not_a_reading' }] } })
  expect(res.status).toBe(200)
  expect((await GrainLot.findById(lot._id).lean() as any).qc.photos[0].tag).toBe('other')
})
