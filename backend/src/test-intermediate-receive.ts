import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo, makeRawMaterial } from './test/http'
import MaterialPO from './models/MaterialPO'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'

// Mirrors test-receipt-guard.ts + test-receipt-reversal.ts, but exercises the intermediate-goods
// PO routes (/api/intermediate-materials/...) — kept in its own file per Task 7 instructions so
// intermediate coverage doesn't get tangled into the raw-materials reversal suite.
const ORG = 'org-a'
const inv = { roles: ['inventory_manager'], orgId: ORG, uid: 'u1' }
const RECEIVE_URL = (id: string) => `/api/intermediate-materials/po/${id}/receive`
const REVERSE_URL = (id: string, receiptId: string) => `/api/intermediate-materials/po/${id}/receipts/${receiptId}/reverse`

// Seed an approved intermediate PO with one line ordered `qtyOrdered`, referencing a real RawMaterial.
async function seedIntermediatePo(qtyOrdered = 750) {
  const mat = await makeRawMaterial(ORG, { category: 'additive' })
  return makeMaterialPo(ORG, { kind: 'intermediate', status: 'approved',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: 0 }] })
}

// Seeds an intermediate-kind PO with one self-describing receipt event that minted one quarantined
// lot — the pre-release state the reversal branch requires (identical shape to raw's seeder).
async function seedIntermediatePoWithReceipt(opts: { qtyOrdered: number; qty: number }) {
  const { qtyOrdered, qty } = opts
  const mat = await makeRawMaterial(ORG, { category: 'additive' })
  const lot = await GrainLot.create({
    orgId: ORG, rawMaterialId: mat._id, lotId: 'GRN-T-9',
    qtyReceived: qty, status: 'quarantined', receivedBy: 'u1', qc: { result: 'hold' },
  })
  const po = await makeMaterialPo(ORG, {
    kind: 'intermediate', status: 'received',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: qty }],
    receipts: [{
      photoUrl: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-1',
      lines: [{ index: 0, materialId: mat._id, qty }], lotIds: [lot._id],
    }],
  })
  const receiptId = String((po.get('receipts') as any[])[0]._id)
  return { poId: String(po._id), receiptId, lotId: String(lot._id) }
}

describe('intermediate receive guard', () => {
  beforeAll(async () => { await connectDB() })
  beforeEach(async () => {
    await Promise.all([MaterialPO.deleteMany({}), GrainLot.deleteMany({}), RawMaterialLedger.deleteMany({})])
  })

  it('no-ops a repeat receive with the same receiptToken (PO stays partially_received)', async () => {
    const po = await seedIntermediatePo(1500)
    const body = { receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-A', received: [{ index: 0, qty: 750 }] }
    await as(inv).post(RECEIVE_URL(po.id)).send(body).expect(200)
    await as(inv).post(RECEIVE_URL(po.id)).send(body).expect(200)
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(750)           // NOT 1500
    expect(fresh.receipts.filter((r: any) => r.receiptToken === 'tok-A')).toHaveLength(1)
    expect(fresh.status).toBe('partially_received')
  })

  it('409s over_receipt_confirm_required when a re-receive would exceed the order (still partially_received)', async () => {
    const po = await seedIntermediatePo(750)
    await as(inv).post(RECEIVE_URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-B', received: [{ index: 0, qty: 500 }] }).expect(200)
    const res = await as(inv).post(RECEIVE_URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-C', received: [{ index: 0, qty: 300 }] }).expect(409)
    expect(res.body.error).toBe('over_receipt_confirm_required')
    expect(res.body.overLines).toEqual([0])
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(500)           // unchanged — the over-receive was blocked
  })

  it('allows the over-receive when confirmOverReceipt is set, and records self-describing receipt', async () => {
    const po = await seedIntermediatePo(750)
    await as(inv).post(RECEIVE_URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-D', received: [{ index: 0, qty: 500 }] }).expect(200)
    await as(inv).post(RECEIVE_URL(po.id))
      .send({ receiptPhoto: 'https://storage.googleapis.com/receipt.jpg', receiptToken: 'tok-E', confirmOverReceipt: true, received: [{ index: 0, qty: 300 }] }).expect(200)
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(800)
    const last = fresh.receipts.find((r: any) => r.receiptToken === 'tok-E')
    expect(last.lines[0].qty).toBe(300)
    expect(last.lotIds).toHaveLength(1)
  })
})

describe('intermediate receipt reverse endpoint', () => {
  beforeAll(async () => { await connectDB() })
  beforeEach(async () => {
    await Promise.all([MaterialPO.deleteMany({}), GrainLot.deleteMany({}), RawMaterialLedger.deleteMany({})])
  })

  it('reverses a quarantined intermediate receipt — full reversal returns to approved', async () => {
    const { poId, receiptId, lotId } = await seedIntermediatePoWithReceipt({ qtyOrdered: 750, qty: 750 })
    const res = await as(inv).post(REVERSE_URL(poId, receiptId)).expect(200)
    expect(res.body.status).toBe('approved')
    expect(await GrainLot.findById(lotId)).toBeNull()       // phantom quarantined lot removed
    const po = await MaterialPO.findById(poId)
    expect(po!.get('lines')[0].qtyReceived).toBe(0)
  })

  it('reverses one of two receipts — leaves the line partially_received', async () => {
    const mat = await makeRawMaterial(ORG, { category: 'additive' })
    const lot1 = await GrainLot.create({
      orgId: ORG, rawMaterialId: mat._id, lotId: 'GRN-T-10',
      qtyReceived: 750, status: 'quarantined', receivedBy: 'u1', qc: { result: 'hold' },
    })
    const po = await makeMaterialPo(ORG, {
      kind: 'intermediate', status: 'received',
      lines: [{ materialId: mat._id, qtyOrdered: 1500, qtyReceived: 1500 }],
      receipts: [
        { photoUrl: 'https://storage.googleapis.com/r1.jpg', receiptToken: 'tok-a',
          lines: [{ index: 0, materialId: mat._id, qty: 750 }], lotIds: [lot1._id] },
        { photoUrl: 'https://storage.googleapis.com/r2.jpg', receiptToken: 'tok-b',
          lines: [{ index: 0, materialId: mat._id, qty: 750 }], lotIds: [] },
      ],
    })
    const poId = String(po._id)
    const receiptId = String((po.get('receipts') as any[])[0]._id)
    const res = await as(inv).post(REVERSE_URL(poId, receiptId)).expect(200)
    expect(res.body.status).toBe('partially_received')
    const reloaded = await MaterialPO.findById(poId)
    expect(reloaded!.get('lines')[0].qtyReceived).toBe(750)
  })

  it('403s a non-inventory role', async () => {
    const { poId, receiptId } = await seedIntermediatePoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await as({ roles: ['packer'], orgId: ORG }).post(REVERSE_URL(poId, receiptId)).expect(403)
  })

  it('409s when the lot is already released', async () => {
    const { poId, receiptId, lotId } = await seedIntermediatePoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await GrainLot.findByIdAndUpdate(lotId, { status: 'open' })
    const res = await as(inv).post(REVERSE_URL(poId, receiptId)).expect(409)
    expect(res.body.error).toBe('receipt_not_reversible')
  })
})
