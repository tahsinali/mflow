import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo, makeRawMaterial } from './test/http'
import MaterialPO from './models/MaterialPO'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'

const ORG = 'org-a'
const inv = { roles: ['inventory_manager'], orgId: ORG, uid: 'u1' }
const URL = (id: string) => `/api/raw-materials/po/${id}/receive`

// Seed an approved raw PO with one line ordered `qtyOrdered`, referencing a real RawMaterial.
async function seedRawPo(qtyOrdered = 750) {
  const mat = await makeRawMaterial(ORG)
  return makeMaterialPo(ORG, { kind: 'raw', status: 'approved',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: 0 }] })
}

describe('raw receive guard', () => {
  beforeAll(async () => { await connectDB() })
  beforeEach(async () => {
    await Promise.all([MaterialPO.deleteMany({}), GrainLot.deleteMany({}), RawMaterialLedger.deleteMany({})])
  })

  it('no-ops a repeat receive with the same receiptToken (PO stays partially_received)', async () => {
    const po = await seedRawPo(1500)
    const body = { receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-A', received: [{ index: 0, qty: 750 }] }
    await as(inv).post(URL(po.id)).send(body).expect(200)
    await as(inv).post(URL(po.id)).send(body).expect(200)
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(750)           // NOT 1500
    expect(fresh.receipts.filter((r: any) => r.receiptToken === 'tok-A')).toHaveLength(1)
    expect(fresh.status).toBe('partially_received')
  })

  it('409s over_receipt_confirm_required when a re-receive would exceed the order (still partially_received)', async () => {
    const po = await seedRawPo(750)
    await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-B', received: [{ index: 0, qty: 500 }] }).expect(200)
    const res = await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-C', received: [{ index: 0, qty: 300 }] }).expect(409)
    expect(res.body.error).toBe('over_receipt_confirm_required')
    expect(res.body.overLines).toEqual([0])
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(500)           // unchanged — the over-receive was blocked
  })

  it('allows the over-receive when confirmOverReceipt is set, and records self-describing receipt', async () => {
    const po = await seedRawPo(750)
    await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-D', received: [{ index: 0, qty: 500 }] }).expect(200)
    await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-E', confirmOverReceipt: true, received: [{ index: 0, qty: 300 }] }).expect(200)
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(800)
    const last = fresh.receipts.find((r: any) => r.receiptToken === 'tok-E')
    expect(last.lines[0].qty).toBe(300)
    expect(last.lotIds).toHaveLength(1)
  })
})
