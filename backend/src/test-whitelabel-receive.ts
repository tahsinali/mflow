import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo } from './test/http'
import ClientSkuMapping from './models/ClientSkuMapping'
import MaterialPO from './models/MaterialPO'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'

// White-label PO receive/reverse: receiving books FINISHED-GOODS stock (FinishedGoodsLot +
// FinishedGoodsLedger 'received' row), not quarantined grain lots. Reversal must refuse once any
// of the minted lots has been dispatched/consumed (on-hand no longer equals producedQty).

const ORG = 'org-wl-recv'

beforeEach(async () => { await connectDB() })

function makeSku(orgId: string, overrides: Record<string, unknown> = {}) {
  return ClientSkuMapping.create({
    orgId, clientGstin: '29AAAAA0000A1Z5', clientSku: 'MK-200', productLabel: 'Makhana 200g',
    productionMode: 'outsourced', ...overrides,
  })
}

// Seeds a whitelabel-kind PO with one self-describing receipt event that minted one fully
// on-hand FG lot — the pre-dispatch state the whitelabel reversal branch requires.
async function seedWhitelabelPoWithReceipt(opts: { qtyOrdered: number; qty: number }) {
  const { qtyOrdered, qty } = opts
  const sku = await makeSku(ORG)
  const lot = await FinishedGoodsLot.create({
    orgId: ORG, source: 'white_label', clientSku: sku.get('clientSku'), productLabel: sku.get('productLabel'),
    producedQty: qty, batchCode: 'VEND-1', createdBy: 'u1',
  })
  await FinishedGoodsLedger.create({ orgId: ORG, lotId: lot._id, delta: qty, reason: 'received', createdBy: 'u1' })
  const po = await makeMaterialPo(ORG, {
    kind: 'whitelabel', status: 'received',
    lines: [{ materialId: sku._id, qtyOrdered, qtyReceived: qty }],
    receipts: [{
      photoUrl: 'https://storage.googleapis.com/r.jpg', receiptToken: 'tok-1',
      lines: [{ index: 0, materialId: sku._id, qty }], lotIds: [lot._id],
    }],
  })
  const receiptId = String((po.get('receipts') as any[])[0]._id)
  return { poId: String(po._id), receiptId, fgLotId: String(lot._id), skuId: String(sku._id) }
}

describe('white-label PO receive guard', () => {
  it('repeat receiptToken is a no-op — no second FG lot minted', async () => {
    const sku = await makeSku(ORG, { clientSku: 'MK-201' })
    const po = await makeMaterialPo(ORG, {
      kind: 'whitelabel', status: 'approved',
      lines: [{ materialId: sku._id, qtyOrdered: 100, qtyReceived: 0 }],
    })
    const body = { receiptToken: 'tok-a', receiptPhoto: 'https://storage.googleapis.com/x.jpg',
      received: [{ index: 0, qty: 100, batchCode: 'B1' }] }
    const res1 = await as({ roles: ['inventory_manager'], orgId: ORG })
      .post(`/api/white-label/po/${po._id}/receive`).send(body).expect(200)
    expect(res1.body.status).toBe('received')
    const res2 = await as({ roles: ['inventory_manager'], orgId: ORG })
      .post(`/api/white-label/po/${po._id}/receive`).send(body).expect(200)
    expect(res2.body.status).toBe('received')
    const lots = await FinishedGoodsLot.find({ orgId: ORG, clientSku: 'MK-201' }).lean()
    expect(lots).toHaveLength(1)
  })

  it('409s an over-receipt from partially_received unless confirmed', async () => {
    const sku = await makeSku(ORG, { clientSku: 'MK-202' })
    const po = await makeMaterialPo(ORG, {
      kind: 'whitelabel', status: 'partially_received',
      lines: [{ materialId: sku._id, qtyOrdered: 100, qtyReceived: 50 }],
    })
    const res = await as({ roles: ['inventory_manager'], orgId: ORG })
      .post(`/api/white-label/po/${po._id}/receive`)
      .send({ receiptToken: 'tok-b', receiptPhoto: 'https://storage.googleapis.com/x.jpg',
        received: [{ index: 0, qty: 60, batchCode: 'B2' }] })
      .expect(409)
    expect(res.body.error).toBe('over_receipt_confirm_required')
    expect(res.body.overLines).toContain(0)

    const res2 = await as({ roles: ['inventory_manager'], orgId: ORG })
      .post(`/api/white-label/po/${po._id}/receive`)
      .send({ receiptToken: 'tok-b', receiptPhoto: 'https://storage.googleapis.com/x.jpg',
        received: [{ index: 0, qty: 60, batchCode: 'B2' }], confirmOverReceipt: true })
      .expect(200)
    expect(res2.body.status).toBe('received')
    const lot = await FinishedGoodsLot.findOne({ orgId: ORG, clientSku: 'MK-202' }).lean()
    expect(lot!.producedQty).toBe(60)
  })
})

describe('white-label PO receipt reverse', () => {
  it('reverses cleanly when the FG lot is fully on-hand — deletes lot + ledger, decrements line', async () => {
    const { poId, receiptId, fgLotId } = await seedWhitelabelPoWithReceipt({ qtyOrdered: 100, qty: 100 })
    const res = await as({ roles: ['inventory_manager'], orgId: ORG, uid: 'u2' })
      .post(`/api/white-label/po/${poId}/receipts/${receiptId}/reverse`).expect(200)
    expect(res.body.status).toBe('approved')
    expect(await FinishedGoodsLot.findById(fgLotId)).toBeNull()
    const ledgerRows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: fgLotId }).lean()
    expect(ledgerRows).toHaveLength(0)
    const po = await MaterialPO.findById(poId)
    expect(po!.get('lines')[0].qtyReceived).toBe(0)
    const r = (po!.get('receipts') as any[]).find(x => String(x._id) === receiptId)
    expect(r.reversedAt).toBeTruthy()
    expect(r.reversedBy).toBe('u2')
  })

  it('refuses receipt_not_reversible once the FG lot has been partly dispatched', async () => {
    const { poId, receiptId, fgLotId } = await seedWhitelabelPoWithReceipt({ qtyOrdered: 100, qty: 100 })
    await FinishedGoodsLedger.create({ orgId: ORG, lotId: fgLotId, delta: -30, reason: 'dispatched', createdBy: 'u1' })
    const res = await as({ roles: ['inventory_manager'], orgId: ORG, uid: 'u2' })
      .post(`/api/white-label/po/${poId}/receipts/${receiptId}/reverse`).expect(409)
    expect(res.body.error).toBe('receipt_not_reversible')
    // Untouched: lot + both ledger rows still present.
    expect(await FinishedGoodsLot.findById(fgLotId)).not.toBeNull()
    const ledgerRows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: fgLotId }).lean()
    expect(ledgerRows).toHaveLength(2)
  })

  it('403s a non-inventory role', async () => {
    const { poId, receiptId } = await seedWhitelabelPoWithReceipt({ qtyOrdered: 100, qty: 100 })
    await as({ roles: ['packer'], orgId: ORG })
      .post(`/api/white-label/po/${poId}/receipts/${receiptId}/reverse`).expect(403)
  })
})
