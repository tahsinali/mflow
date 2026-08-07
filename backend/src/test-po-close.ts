import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo, makeOrg } from './test/http'
import { reverseReceipt } from './services/receiptReversal'
import { upsertPayableCommittedForPo } from './services/accountEntries'
import MaterialPO from './models/MaterialPO'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'

// Payable AMOUNTS (receipt-based, full vs short) are asserted deterministically at the service level
// in test-accounts-hooks.ts. Here markPayableDueForPo / cancelEntryForSource are fire-and-forget (as
// in the receive handlers), so these route tests assert the close STATE + the synchronous `received`
// flag in the response (which proves the pay-or-cancel branch taken) rather than racing the AP write.

// PO close-out lifecycle: a receipt that satisfies every line AUTO-CLOSES the PO (status 'closed',
// closeReason 'fully_received'); a stock manager can SHORT-CLOSE a partially/never-received PO via
// POST /po/:id/close (closeReason 'short_closed'). Payables finalise at what was actually received.
// Packing kind is used throughout (fungible ledger, no quarantine) to keep the receive path simple.

const mgr = (orgId: string) => as({ roles: ['inventory_manager'], orgId, uid: 'u1', displayName: 'Ivy' })
const photo = 'https://storage.googleapis.com/r.jpg'

async function pouch(orgId: string) {
  return PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'Pouch', tracking: 'manual', createdBy: 'seed' })
}

async function openPo(orgId: string, materialId: unknown, status = 'approved', qtyReceived = 0) {
  return makeMaterialPo(orgId, {
    kind: 'packing', status,
    lines: [{ materialId, qtyOrdered: 1000, qtyReceived, gstRate: 0 }],
  })
}

beforeEach(async () => { await connectDB() })

describe('auto-close on full fulfilment', () => {
  it('a receipt that completes every line closes the PO (closeReason fully_received)', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const po = await openPo(orgId, mat._id)
    const res = await mgr(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 1000, cost: 10 }], receiptPhoto: photo })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('closed')

    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.status).toBe('closed')
    expect(fresh.closeReason).toBe('fully_received')
    expect(fresh.closedBy).toBe('u1')
    expect(fresh.closedAt).toBeTruthy()
  })

  it('a receipt that leaves any line short stays partially_received (not closed)', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const po = await openPo(orgId, mat._id)
    const res = await mgr(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 400, cost: 10 }], receiptPhoto: photo })
    expect(res.body.status).toBe('partially_received')
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.closeReason).toBeFalsy()
  })
})

describe('short-close via POST /po/:id/close', () => {
  it('closes a partially-received PO short (received:true → payable billed at what was received)', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const po = await openPo(orgId, mat._id)
    await mgr(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 400, cost: 10 }], receiptPhoto: photo }).expect(200)

    const res = await mgr(orgId).post(`/api/materials/po/${po._id}/close`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, received: true }) // received:true → markPayableDueForPo branch

    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.status).toBe('closed')
    expect(fresh.closeReason).toBe('short_closed')
    expect(fresh.closedByName).toBe('Ivy')
  })

  it('closes an approved PO with nothing received (received:false → committed payable cancelled)', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const po = await openPo(orgId, mat._id)
    await upsertPayableCommittedForPo(orgId, po) // committed AP at approval time

    const res = await mgr(orgId).post(`/api/materials/po/${po._id}/close`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, received: false }) // received:false → cancelEntryForSource branch

    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.status).toBe('closed')
    expect(fresh.closeReason).toBe('short_closed')
  })

  it('409s a close on a non-receivable PO (draft / already closed)', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const draft = await openPo(orgId, mat._id, 'draft')
    expect((await mgr(orgId).post(`/api/materials/po/${draft._id}/close`)).status).toBe(409)

    const closed = await openPo(orgId, mat._id, 'closed', 1000)
    expect((await mgr(orgId).post(`/api/materials/po/${closed._id}/close`)).status).toBe(409)
  })

  it('denies a non-stock-manager role', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const po = await openPo(orgId, mat._id)
    const res = await as({ roles: ['packer'], orgId }).post(`/api/materials/po/${po._id}/close`)
    expect(res.status).toBe(403)
  })
})

describe('reversal reopens a closed PO', () => {
  it('reversing the receipt that auto-closed a PO drops the close-out stamp and reopens it', async () => {
    const orgId = await makeOrg()
    const mat = await pouch(orgId)
    const po = await openPo(orgId, mat._id)
    await mgr(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 1000, cost: 10 }], receiptPhoto: photo }).expect(200)
    expect((await MaterialPO.findById(po._id).lean() as any).status).toBe('closed')

    const receiptId = String(((await MaterialPO.findById(po._id))!.get('receipts') as any[])[0]._id)
    const out = await reverseReceipt({ orgId, poId: String(po._id), receiptId, by: 'u2' })
    expect(out.status).toBe('approved') // fully un-received

    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.closeReason).toBeFalsy()
    expect(fresh.closedAt).toBeFalsy()
    expect(await MaterialLedger.countDocuments({ orgId, materialId: mat._id, reason: 'receipt_reversal' })).toBe(1)
  })
})
