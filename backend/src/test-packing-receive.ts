import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo, makeOrg } from './test/http'
import { reverseReceipt } from './services/receiptReversal'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'

// Task 8 — packing PO receive: idempotency token + soft over-receipt guard on POST /po/:id/receive,
// plus compensating-ledger reversal via POST /po/:id/receipts/:receiptId/reverse. Packing books
// fungible MaterialLedger rows (no quarantined lots like raw/intermediate), so reversal inserts a
// negative ledger row gated on current on-hand rather than deleting a lot.

const mgr = (orgId: string) => as({ roles: ['inventory_manager'], orgId, uid: 'u1' })

async function makePackingMaterial(orgId: string, overrides: Record<string, unknown> = {}) {
  return PackingMaterial.create({
    orgId, category: 'blank_pouch', name: 'Test Pouch', tracking: 'manual', createdBy: 'seed', ...overrides,
  })
}

async function onHandOf(orgId: string, materialId: string) {
  const rows = await MaterialLedger.find({ orgId, materialId }).select('delta').lean()
  return rows.reduce((s, r) => s + (r.delta as number), 0)
}

// Seeds a packing-kind PO with one self-describing receipt event (receipts[].lines, NO lotIds — packing
// has no lots) and a matching MaterialLedger receipt row so on-hand reflects the receipt.
async function seedPackingPoWithReceipt(orgId: string, opts: { qtyOrdered: number; qty: number }) {
  const { qtyOrdered, qty } = opts
  const mat = await makePackingMaterial(orgId)
  await MaterialLedger.create({ orgId, materialId: mat._id, delta: qty, reason: 'receipt', createdBy: 'u1' })
  const po = await makeMaterialPo(orgId, {
    kind: 'packing', status: 'received',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: qty }],
    receipts: [{
      photoUrl: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-1',
      lines: [{ index: 0, materialId: mat._id, qty }],
    }],
  })
  const receiptId = String((po.get('receipts') as any[])[0]._id)
  return { poId: String(po._id), receiptId, materialId: String(mat._id) }
}

beforeEach(async () => { await connectDB() })

describe('packing PO receive — guard', () => {
  it('a repeat receiptToken is a no-op (does not double-book the ledger)', async () => {
    const orgId = await makeOrg()
    const mat = await makePackingMaterial(orgId)
    const po = await makeMaterialPo(orgId, {
      kind: 'packing', status: 'approved',
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 0 }],
    })
    const body = { received: [{ index: 0, qty: 400 }], receiptPhoto: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-x' }

    const first = await mgr(orgId).post(`/api/materials/po/${po._id}/receive`).send(body)
    expect(first.status).toBe(200)
    expect(first.body.status).toBe('partially_received')

    const second = await mgr(orgId).post(`/api/materials/po/${po._id}/receive`).send(body)
    expect(second.status).toBe(200)
    expect(second.body.status).toBe('partially_received')

    expect(await MaterialLedger.countDocuments({ orgId, materialId: mat._id })).toBe(1)
    expect(await onHandOf(orgId, String(mat._id))).toBe(400)
  })

  it('over-receipt from partially_received requires explicit confirmation', async () => {
    const orgId = await makeOrg()
    const mat = await makePackingMaterial(orgId)
    const po = await makeMaterialPo(orgId, {
      kind: 'packing', status: 'partially_received',
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 900 }],
    })
    const res = await mgr(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 200 }], receiptPhoto: 'https://storage.googleapis.com/r.jpg' })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('over_receipt_confirm_required')
    expect(res.body.overLines).toEqual([0])
    expect(await MaterialLedger.countDocuments({ orgId, materialId: mat._id })).toBe(0)
  })

  it('over-receipt proceeds once confirmed', async () => {
    const orgId = await makeOrg()
    const mat = await makePackingMaterial(orgId)
    const po = await makeMaterialPo(orgId, {
      kind: 'packing', status: 'partially_received',
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 900 }],
    })
    const res = await mgr(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 200 }], receiptPhoto: 'https://storage.googleapis.com/r.jpg', confirmOverReceipt: true })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('received')
  })
})

describe('packing PO reverse — compensating ledger', () => {
  it('reverses cleanly when stock is untouched: negative compensating ledger, on-hand returns to prior', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId, materialId } = await seedPackingPoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    expect(await onHandOf(orgId, materialId)).toBe(1000)

    const res = await mgr(orgId).post(`/api/materials/po/${poId}/receipts/${receiptId}/reverse`)
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('approved') // fully un-received: back to 0/1000

    expect(await onHandOf(orgId, materialId)).toBe(0)
    const rows = await MaterialLedger.find({ orgId, materialId }).lean()
    expect(rows.some(r => r.reason === 'receipt_reversal' && r.delta === -1000)).toBe(true)
  })

  it('refuses receipt_not_reversible when stock has already been consumed', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId, materialId } = await seedPackingPoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    await MaterialLedger.create({ orgId, materialId, delta: -900, reason: 'consumption', createdBy: 'u1' })
    expect(await onHandOf(orgId, materialId)).toBe(100)

    const res = await mgr(orgId).post(`/api/materials/po/${poId}/receipts/${receiptId}/reverse`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('receipt_not_reversible')
    // on-hand untouched by the refused reversal
    expect(await onHandOf(orgId, materialId)).toBe(100)
  })

  it('non-inventory role is denied', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId } = await seedPackingPoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    const res = await as({ roles: ['packer'], orgId }).post(`/api/materials/po/${poId}/receipts/${receiptId}/reverse`)
    expect(res.status).toBe(403)
  })

  it('concurrent double-submit: exactly one reversal wins, on-hand decremented by receipt qty exactly once', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId, materialId } = await seedPackingPoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    expect(await onHandOf(orgId, materialId)).toBe(1000)

    const results = await Promise.allSettled([
      reverseReceipt({ orgId, poId, receiptId, by: 'u2' }),
      reverseReceipt({ orgId, poId, receiptId, by: 'u3' }),
    ])

    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason.message).toBe('receipt_already_reversed')

    // On-hand decremented exactly once: back to 0, not -1000.
    expect(await onHandOf(orgId, materialId)).toBe(0)
    const reversalRows = await MaterialLedger.find({ orgId, materialId, reason: 'receipt_reversal' }).lean()
    expect(reversalRows).toHaveLength(1)
    expect(reversalRows[0].delta).toBe(-1000)
  })
})
