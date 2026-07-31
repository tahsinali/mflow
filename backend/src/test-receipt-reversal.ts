import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { reverseReceipt } from './services/receiptReversal'
import { as, makeRawMaterial, makeMaterialPo } from './test/http'
import MaterialPO from './models/MaterialPO'
import GrainLot from './models/GrainLot'

// Seeds a raw-kind PO with one self-describing receipt event that minted one quarantined lot —
// the pre-release state the raw/intermediate reversal branch requires. Mirrors the shape Task 6's
// /receive route will actually write (receipts[].lines + receipts[].lotIds).
const ORG = 'org-a'
async function seedRawPoWithReceipt(opts: { qtyOrdered: number; qty: number }) {
  const { qtyOrdered, qty } = opts
  const mat = await makeRawMaterial(ORG)
  const lot = await GrainLot.create({
    orgId: ORG, rawMaterialId: mat._id, lotId: 'GRN-T-1',
    qtyReceived: qty, status: 'quarantined', receivedBy: 'u1', qc: { result: 'hold' },
  })
  const po = await makeMaterialPo(ORG, {
    kind: 'raw', status: 'received',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: qty }],
    receipts: [{
      photoUrl: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-1',
      lines: [{ index: 0, materialId: mat._id, qty }], lotIds: [lot._id],
    }],
  })
  const receiptId = String((po.get('receipts') as any[])[0]._id)
  return { poId: String(po._id), receiptId, lotId: String(lot._id) }
}

beforeEach(async () => { await connectDB() })

describe('reverseReceipt — raw/intermediate', () => {
  it('deletes the quarantined lot, decrements the line, marks the receipt reversed', async () => {
    const { poId, receiptId, lotId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    const out = await reverseReceipt({ orgId: ORG, poId, receiptId, by: 'u2' })
    expect(out.status).toBe('approved')                      // back to 0 received → not 'received'/'partially_received'
    expect(await GrainLot.findById(lotId)).toBeNull()        // phantom lot gone
    const po = await MaterialPO.findById(poId)
    expect(po!.get('lines')[0].qtyReceived).toBe(0)
    const r = (po!.get('receipts') as any[]).find(x => String(x._id) === receiptId)
    expect(r.reversedAt).toBeTruthy(); expect(r.reversedBy).toBe('u2')
  })

  it('leaves the line partially received when a second, untouched receipt remains', async () => {
    const mat = await makeRawMaterial(ORG)
    const lot1 = await GrainLot.create({
      orgId: ORG, rawMaterialId: mat._id, lotId: 'GRN-T-1',
      qtyReceived: 400, status: 'quarantined', receivedBy: 'u1', qc: { result: 'hold' },
    })
    const po = await makeMaterialPo(ORG, {
      kind: 'raw', status: 'received',
      lines: [{ materialId: mat._id, qtyOrdered: 750, qtyReceived: 750 }],
      receipts: [
        { photoUrl: 'https://storage.googleapis.com/r1.jpg', receiptToken: 'tok-1',
          lines: [{ index: 0, materialId: mat._id, qty: 400 }], lotIds: [lot1._id] },
        { photoUrl: 'https://storage.googleapis.com/r2.jpg', receiptToken: 'tok-2',
          lines: [{ index: 0, materialId: mat._id, qty: 350 }], lotIds: [] },
      ],
    })
    const receiptId = String((po.get('receipts') as any[])[0]._id)
    const out = await reverseReceipt({ orgId: ORG, poId: String(po._id), receiptId, by: 'u2' })
    expect(out.status).toBe('partially_received')
    const reloaded = await MaterialPO.findById(po._id)
    expect(reloaded!.get('lines')[0].qtyReceived).toBe(350)
  })

  it('refuses when the lot is already released (open) — pre-release policy', async () => {
    const { poId, receiptId, lotId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await GrainLot.findByIdAndUpdate(lotId, { status: 'open' })
    await expect(reverseReceipt({ orgId: ORG, poId, receiptId, by: 'u2' }))
      .rejects.toThrow('receipt_not_reversible')
  })

  it('refuses a double reversal', async () => {
    const { poId, receiptId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await reverseReceipt({ orgId: ORG, poId, receiptId, by: 'u2' })
    await expect(reverseReceipt({ orgId: ORG, poId, receiptId, by: 'u2' }))
      .rejects.toThrow('receipt_already_reversed')
  })

  it('throws receipt_not_found for an unknown receipt id', async () => {
    const { poId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await expect(reverseReceipt({ orgId: ORG, poId, receiptId: '000000000000000000000000', by: 'u2' }))
      .rejects.toThrow('receipt_not_found')
  })

  it('throws po_not_found for an unknown PO id', async () => {
    await expect(reverseReceipt({ orgId: ORG, poId: '000000000000000000000000', receiptId: '000000000000000000000000', by: 'u2' }))
      .rejects.toThrow('po_not_found')
  })

  it('throws receipt_not_reversible for a pre-feature receipt with no lines (not self-describing)', async () => {
    const mat = await makeRawMaterial(ORG)
    const po = await makeMaterialPo(ORG, {
      kind: 'raw', status: 'received',
      lines: [{ materialId: mat._id, qtyOrdered: 750, qtyReceived: 750 }],
      // Pre-feature receipt: only photoUrl, no lines/lotIds — predates this feature and cannot be
      // unwound because it doesn't record what it added.
      receipts: [{ photoUrl: 'https://storage.googleapis.com/legacy.jpg' }],
    })
    const receiptId = String((po.get('receipts') as any[])[0]._id)
    await expect(reverseReceipt({ orgId: ORG, poId: String(po._id), receiptId, by: 'u2' }))
      .rejects.toThrow('receipt_not_reversible')
  })
})

describe('POST raw reverse endpoint', () => {
  it('reverses via HTTP and 403s a non-inventory role', async () => {
    // Two receipts on one line (order 1500) so reversing only the first leaves the PO
    // 'partially_received' (750/1500) rather than fully un-received.
    const mat = await makeRawMaterial(ORG)
    const lot1 = await GrainLot.create({
      orgId: ORG, rawMaterialId: mat._id, lotId: 'GRN-T-2',
      qtyReceived: 750, status: 'quarantined', receivedBy: 'u1', qc: { result: 'hold' },
    })
    const po = await makeMaterialPo(ORG, {
      kind: 'raw', status: 'received',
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

    await as({ roles: ['packer'], orgId: ORG })
      .post(`/api/raw-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(403)

    const res = await as({ roles: ['inventory_manager'], orgId: ORG, uid: 'u2' })
      .post(`/api/raw-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(200)
    expect(res.body.status).toBe('partially_received')
  })

  it('409s when the lot is already released', async () => {
    const { poId, receiptId, lotId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await GrainLot.findByIdAndUpdate(lotId, { status: 'open' })
    const res = await as({ roles: ['inventory_manager'], orgId: ORG, uid: 'u2' })
      .post(`/api/raw-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(409)
    expect(res.body.error).toBe('receipt_not_reversible')
  })
})
