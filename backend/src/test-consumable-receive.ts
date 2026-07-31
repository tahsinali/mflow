import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo, makeOrg } from './test/http'
import Consumable from './models/Consumable'
import ConsumableLedger from './models/ConsumableLedger'

// Task 9 — consumable PO receive: idempotency token + soft over-receipt guard on POST /po/:id/receive,
// plus compensating-ledger reversal via POST /po/:id/receipts/:receiptId/reverse. Consumables book
// fungible ConsumableLedger rows (no quarantined lots like raw/intermediate), so reversal inserts a
// negative ledger row gated on current on-hand rather than deleting a lot. Note: this route gates with
// `inv(res)` (INV_ROLES = plant_manager/inventory_manager), not the wider ACCESS_ROLES.

const mgr = (orgId: string) => as({ roles: ['inventory_manager'], orgId, uid: 'u1' })

async function makeConsumable(orgId: string, overrides: Record<string, unknown> = {}) {
  return Consumable.create({ orgId, name: 'Test Hairnet', unit: 'pieces', createdBy: 'seed', ...overrides })
}

async function onHandOf(orgId: string, consumableId: string) {
  const rows = await ConsumableLedger.find({ orgId, consumableId }).select('delta').lean()
  return rows.reduce((s, r) => s + (r.delta as number), 0)
}

// Seeds a consumable-kind PO with one self-describing receipt event (receipts[].lines, NO lotIds —
// consumables have no lots) and a matching ConsumableLedger receipt row so on-hand reflects the receipt.
async function seedConsumablePoWithReceipt(orgId: string, opts: { qtyOrdered: number; qty: number }) {
  const { qtyOrdered, qty } = opts
  const mat = await makeConsumable(orgId)
  await ConsumableLedger.create({ orgId, consumableId: mat._id, delta: qty, reason: 'receipt', createdBy: 'u1' })
  const po = await makeMaterialPo(orgId, {
    kind: 'consumable', status: 'received',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: qty }],
    receipts: [{
      photoUrl: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-1',
      lines: [{ index: 0, materialId: mat._id, qty }],
    }],
  })
  const receiptId = String((po.get('receipts') as any[])[0]._id)
  return { poId: String(po._id), receiptId, consumableId: String(mat._id) }
}

beforeEach(async () => { await connectDB() })

describe('consumable PO receive — guard', () => {
  it('a repeat receiptToken is a no-op (does not double-book the ledger)', async () => {
    const orgId = await makeOrg()
    const mat = await makeConsumable(orgId)
    const po = await makeMaterialPo(orgId, {
      kind: 'consumable', status: 'approved',
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 0 }],
    })
    const body = { received: [{ index: 0, qty: 400 }], receiptPhoto: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-x' }

    const first = await mgr(orgId).post(`/api/consumables/po/${po._id}/receive`).send(body)
    expect(first.status).toBe(200)
    expect(first.body.status).toBe('partially_received')

    const second = await mgr(orgId).post(`/api/consumables/po/${po._id}/receive`).send(body)
    expect(second.status).toBe(200)
    expect(second.body.status).toBe('partially_received')

    expect(await ConsumableLedger.countDocuments({ orgId, consumableId: mat._id })).toBe(1)
    expect(await onHandOf(orgId, String(mat._id))).toBe(400)
  })

  it('over-receipt from partially_received requires explicit confirmation', async () => {
    const orgId = await makeOrg()
    const mat = await makeConsumable(orgId)
    const po = await makeMaterialPo(orgId, {
      kind: 'consumable', status: 'partially_received',
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 900 }],
    })
    const res = await mgr(orgId).post(`/api/consumables/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 200 }], receiptPhoto: 'https://storage.googleapis.com/r.jpg' })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('over_receipt_confirm_required')
    expect(res.body.overLines).toEqual([0])
    expect(await ConsumableLedger.countDocuments({ orgId, consumableId: mat._id })).toBe(0)
  })

  it('over-receipt proceeds once confirmed', async () => {
    const orgId = await makeOrg()
    const mat = await makeConsumable(orgId)
    const po = await makeMaterialPo(orgId, {
      kind: 'consumable', status: 'partially_received',
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 900 }],
    })
    const res = await mgr(orgId).post(`/api/consumables/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 200 }], receiptPhoto: 'https://storage.googleapis.com/r.jpg', confirmOverReceipt: true })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('received')
  })
})

describe('consumable PO reverse — compensating ledger', () => {
  it('reverses cleanly when stock is untouched: negative compensating ledger, on-hand returns to prior', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId, consumableId } = await seedConsumablePoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    expect(await onHandOf(orgId, consumableId)).toBe(1000)

    const res = await mgr(orgId).post(`/api/consumables/po/${poId}/receipts/${receiptId}/reverse`)
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('approved') // fully un-received: back to 0/1000

    expect(await onHandOf(orgId, consumableId)).toBe(0)
    const rows = await ConsumableLedger.find({ orgId, consumableId }).lean()
    expect(rows.some(r => r.reason === 'receipt_reversal' && r.delta === -1000)).toBe(true)
  })

  it('refuses receipt_not_reversible when stock has already been consumed', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId, consumableId } = await seedConsumablePoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    await ConsumableLedger.create({ orgId, consumableId, delta: -900, reason: 'adjustment', createdBy: 'u1' })
    expect(await onHandOf(orgId, consumableId)).toBe(100)

    const res = await mgr(orgId).post(`/api/consumables/po/${poId}/receipts/${receiptId}/reverse`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('receipt_not_reversible')
    // on-hand untouched by the refused reversal
    expect(await onHandOf(orgId, consumableId)).toBe(100)
  })

  it('non-inventory role is denied (ACCESS_ROLES supervisor is not enough — inv() is stricter)', async () => {
    const orgId = await makeOrg()
    const { poId, receiptId } = await seedConsumablePoWithReceipt(orgId, { qtyOrdered: 1000, qty: 1000 })
    const res = await as({ roles: ['packer'], orgId }).post(`/api/consumables/po/${poId}/receipts/${receiptId}/reverse`)
    expect(res.status).toBe(403)
  })
})
