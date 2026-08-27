import { describe, it, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeMaterialPo, makeOrg, makeRawMaterial, expectDenied } from './test/http'
import { markPayableDueForPo, upsertPayableCommittedForPo, settleEntry } from './services/accountEntries'
import { reverseReceipt } from './services/receiptReversal'
import MaterialPO from './models/MaterialPO'
import AccountEntry from './models/AccountEntry'
import GrainLot from './models/GrainLot'
import PackingMaterial from './models/PackingMaterial'
import Vendor from './models/Vendor'

// Price correction on a frozen PO. Regression cover for the real incident: a raw PO was received and
// short-closed with a fat-fingered ₹/unit on one line (₹1,24,023/kg for amaranth), which put a ₹77-lakh
// payable on the Payables page. Nothing could fix it — the line price is read-only from approval on,
// the payable is a snapshot of it, and no path recomputed either. POST /po/:id/prices is that path.

const pm = (orgId: string) => as({ roles: ['plant_manager'], orgId, uid: 'pm1', displayName: 'Tahsin' })
const inv = (orgId: string) => as({ roles: ['inventory_manager'], orgId, uid: 'iv1', displayName: 'Ivy' })
const photo = 'https://storage.googleapis.com/r.jpg'

let orgId: string
let vendorId: mongoose.Types.ObjectId
beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, { settings: { defaultPayableTermsDays: 15 } })
  vendorId = (await Vendor.create({ orgId, name: 'Prestige', paymentTermsDays: 30, createdBy: 'seed' }))._id as any
})

// A short-closed raw PO with two lines, the second priced 1000× too high, plus the quarantined lots
// and the self-describing receipt its receive route would have written. Mirrors the incident exactly.
async function closedPoWithTypo() {
  const wheat = await makeRawMaterial(orgId, { name: 'Wheat', varietyKey: 'wheat', category: 'grain' })
  const amaranth = await makeRawMaterial(orgId, { name: 'Amaranth', varietyKey: 'amaranth', category: 'grain' })
  const lots = await GrainLot.create([
    { orgId, rawMaterialId: wheat._id, lotId: 'L-1', qtyReceived: 300, unitCost: 42, status: 'quarantined', receivedBy: 'iv1' },
    { orgId, rawMaterialId: amaranth._id, lotId: 'L-2', qtyReceived: 60, unitCost: 124023, status: 'quarantined', receivedBy: 'iv1' },
  ])
  const po = await makeMaterialPo(orgId, {
    kind: 'raw', status: 'closed', closeReason: 'short_closed', vendorId,
    receivedAt: new Date('2026-08-25T00:00:00Z'),
    lines: [
      { materialId: wheat._id, qtyOrdered: 400, qtyReceived: 300, estUnitCost: 42, unitCost: 42, gstRate: 0 },
      { materialId: amaranth._id, qtyOrdered: 60, qtyReceived: 60, estUnitCost: 124023, unitCost: 124023, gstRate: 0 },
    ],
    receipts: [{
      photoUrl: photo, receivedBy: 'iv1', receivedByName: 'Ivy', receiptToken: 't1',
      lines: [{ index: 0, materialId: wheat._id, qty: 300, unitCost: 42 },
              { index: 1, materialId: amaranth._id, qty: 60, unitCost: 124023 }],
      lotIds: lots.map(l => l._id),
    }],
  })
  await markPayableDueForPo(orgId, po)
  return { po, amaranth, lots }
}

const payableFor = (poId: any) => AccountEntry.findOne({ orgId, 'source.kind': 'material_po', 'source.id': poId })

describe('correcting a price on a closed PO', () => {
  it('restates the payable at the received qty — the ₹77-lakh typo becomes the real figure', async () => {
    const { po } = await closedPoWithTypo()
    expect((await payableFor(po._id))!.get('amount')).toBeCloseTo(7453980, 1)  // 300×42 + 60×124023

    const res = await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`)
      .send({ prices: [{ index: 1, unitCost: 125 }] })
    expect(res.status).toBe(200)
    expect(res.body.amount).toBeCloseTo(20100, 1)                            // 300×42 + 60×125
    expect((await payableFor(po._id))!.get('amount')).toBeCloseTo(20100, 1)
  })

  it('rewrites the line price, the receipt line and the cost stamped on the lot it minted', async () => {
    const { po, lots } = await closedPoWithTypo()
    await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices: [{ index: 1, unitCost: 125 }] })

    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[1].unitCost).toBe(125)
    expect(fresh.lines[0].unitCost).toBe(42)                                 // untouched line stays put
    expect(fresh.lines[1].estUnitCost).toBe(124023)                          // the raise estimate is history
    expect(fresh.receipts[0].lines[1].unitCost).toBe(125)
    expect((await GrainLot.findById(lots[1]._id))!.get('unitCost')).toBe(125)
    expect((await GrainLot.findById(lots[0]._id))!.get('unitCost')).toBe(42)
  })

  it('moves nothing else — the PO stays closed and its close-out stamp survives', async () => {
    const { po } = await closedPoWithTypo()
    await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices: [{ index: 1, unitCost: 125 }] })
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.status).toBe('closed')
    expect(fresh.closeReason).toBe('short_closed')
    expect(fresh.lines[1].qtyReceived).toBe(60)
  })

  it('restates a SETTLED payable without un-settling it', async () => {
    const { po } = await closedPoWithTypo()
    const entry = await payableFor(po._id)
    await settleEntry({ locals: { orgId, uid: 'pm1', displayName: 'Tahsin' } } as any, String(entry!._id))

    await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices: [{ index: 1, unitCost: 125 }] })
    const after = await payableFor(po._id)
    expect(after!.get('amount')).toBeCloseTo(20100, 1)
    expect(after!.get('status')).toBe('settled')                             // paid stays paid
  })

  it('leaves a cancelled payable cancelled and at its cancelled amount', async () => {
    const { po } = await closedPoWithTypo()
    await AccountEntry.updateOne({ orgId, 'source.id': po._id }, { $set: { status: 'cancelled' } })
    await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices: [{ index: 1, unitCost: 125 }] })
    const after = await payableFor(po._id)
    expect(after!.get('status')).toBe('cancelled')
    expect(after!.get('amount')).toBeCloseTo(7453980, 1)                     // untouched
  })
})

describe('who and what may be corrected', () => {
  it('an approved (not yet received) PO bills the ORDERED qty at the corrected price', async () => {
    const mat = await makeRawMaterial(orgId, { category: 'grain' })
    const po = await makeMaterialPo(orgId, {
      kind: 'raw', status: 'approved', vendorId,
      lines: [{ materialId: mat._id, qtyOrdered: 100, qtyReceived: 0, estUnitCost: 900, gstRate: 0 }],
    })
    await upsertPayableCommittedForPo(orgId, po)
    expect((await payableFor(po._id))!.get('amount')).toBeCloseTo(90000, 1)  // 100 ordered × the typo'd 900
    const res = await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices: [{ index: 0, unitCost: 90 }] })
    expect(res.body.amount).toBeCloseTo(9000, 1)                             // 100 ordered × 90, none received yet
  })

  it('refuses a draft — draft lines are still edited wholesale through PATCH', async () => {
    const mat = await makeRawMaterial(orgId, { category: 'grain' })
    const po = await makeMaterialPo(orgId, { kind: 'raw', status: 'draft', vendorId,
      lines: [{ materialId: mat._id, qtyOrdered: 10, estUnitCost: 5, gstRate: 0 }] })
    const res = await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices: [{ index: 0, unitCost: 7 }] })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('not_correctable')
  })

  it('is approvers only — an inventory manager cannot restate what the business owes', async () => {
    const { po } = await closedPoWithTypo()
    expectDenied(await inv(orgId).post(`/api/raw-materials/po/${po._id}/prices`)
      .send({ prices: [{ index: 1, unitCost: 125 }] }), [403])
    expect((await MaterialPO.findById(po._id).lean() as any).lines[1].unitCost).toBe(124023)
  })

  it('rejects a zero, negative or out-of-range price rather than silently wiping the payable', async () => {
    const { po } = await closedPoWithTypo()
    for (const prices of [[{ index: 1, unitCost: 0 }], [{ index: 1, unitCost: -5 }], [{ index: 9, unitCost: 125 }], []]) {
      const res = await pm(orgId).post(`/api/raw-materials/po/${po._id}/prices`).send({ prices })
      expect(res.status, JSON.stringify(prices)).toBe(400)
      expect(res.body.error).toBe('invalid_value')
    }
    expect((await payableFor(po._id))!.get('amount')).toBeCloseTo(7453980, 1)
  })

  it('is scoped to the caller\'s org — another tenant\'s PO is not found', async () => {
    const { po } = await closedPoWithTypo()
    const other = await makeOrg()
    expectDenied(await pm(other).post(`/api/raw-materials/po/${po._id}/prices`)
      .send({ prices: [{ index: 1, unitCost: 125 }] }), [404])
  })
})

describe('reversing a receipt restates the payable', () => {
  it('un-receiving goods restates the stale payable instead of leaving it standing', async () => {
    const mat = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'Pouch', tracking: 'manual', createdBy: 'seed' })
    const po = await makeMaterialPo(orgId, { kind: 'packing', status: 'approved', vendorId,
      lines: [{ materialId: mat._id, qtyOrdered: 1000, qtyReceived: 0, estUnitCost: 10, gstRate: 0 }] })
    const recv = await inv(orgId).post(`/api/materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 600, cost: 10 }], receiptPhoto: photo })
    expect(recv.body.status).toBe('partially_received')

    // Short-close it: the payable finalises at the 600 that actually arrived. (The route fires the AP
    // hook fire-and-forget, so drive it directly here rather than racing that write.)
    const received = await MaterialPO.findById(po._id) as any
    received.set({ status: 'closed', closeReason: 'short_closed' })
    await received.save()
    await markPayableDueForPo(orgId, received)
    expect((await payableFor(po._id))!.get('amount')).toBeCloseTo(6000, 1)

    // Now un-receive it. Before this fix the ₹6,000 for 600 pouches stayed on the Payables page even
    // though no pouches are booked any more. The PO is live again, so it restates to the commitment.
    const out = await reverseReceipt({ orgId, poId: String(po._id), receiptId: String(received.get('receipts')[0]._id), by: 'iv1' })
    expect(out.status).toBe('approved')
    expect((await MaterialPO.findById(po._id).lean() as any).lines[0].qtyReceived).toBe(0)
    expect((await payableFor(po._id))!.get('amount')).toBeCloseTo(10000, 1)   // 1000 ordered × 10
  })
})
