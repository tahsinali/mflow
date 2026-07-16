import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import MaterialPO from './models/MaterialPO'
import { as, makeOrg, makeRawMaterial, makeMaterialPo } from './test/http'

// A goods receipt REQUIRES at least one receipt photo (server-side, not just the UI), and the photo
// URL is persisted on the PO's receipts[]. Also covers the plant-manager-only PO-notification
// recipient list stored in org settings.

let orgId: string
const mgr = () => as({ roles: ['inventory_manager'], orgId })
const pm = () => as({ roles: ['plant_manager'], orgId })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function approvedRawPo() {
  const mat = await makeRawMaterial(orgId, { name: 'Wheat', varietyKey: 'wheat', category: 'grain' })
  return makeMaterialPo(orgId, { kind: 'raw', status: 'approved', lines: [{ materialId: mat._id, qtyOrdered: 100, estUnitCost: 20 }] })
}

test('receive is REJECTED without a receipt photo', async () => {
  const po = await approvedRawPo()
  const res = await mgr().post(`/api/raw-materials/po/${po._id}/receive`).send({ received: [{ index: 0, qty: 40 }] })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('receipt_photo_required')
  // nothing received, PO untouched
  const fresh = await MaterialPO.findById(po._id)
  expect(fresh!.get('status')).toBe('approved')
})

test('a non-https photo value does not satisfy the requirement', async () => {
  const po = await approvedRawPo()
  const res = await mgr().post(`/api/raw-materials/po/${po._id}/receive`)
    .send({ received: [{ index: 0, qty: 40 }], receiptPhotos: ['not-a-url', ''] })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('receipt_photo_required')
})

test('receive with a photo succeeds and stores it on receipts[]', async () => {
  const po = await approvedRawPo()
  const url = 'https://storage.googleapis.com/mflow/receipts/x.jpg'
  const res = await mgr().post(`/api/raw-materials/po/${po._id}/receive`)
    .send({ received: [{ index: 0, qty: 40, cost: 21 }], receiptPhoto: url })
  expect(res.status).toBe(200)
  const fresh = await MaterialPO.findById(po._id)
  const receipts = fresh!.get('receipts') as any[]
  expect(receipts).toHaveLength(1)
  expect(receipts[0].photoUrl).toBe(url)
  expect(receipts[0].receivedBy).toBeTruthy()
})

test('PO notification recipients: PM can save + read back; invalid email rejected; non-PM denied', async () => {
  // save a valid list (de-dupes + lowercases)
  const ok = await pm().patch('/api/admin/scheduling-config').send({ poNotifyEmails: ['Buyer@millstory.in', 'buyer@millstory.in', 'store@millstory.in'] })
  expect(ok.status).toBe(200)
  const cfg = await pm().get('/api/admin/scheduling-config')
  expect(cfg.body.poNotifyEmails).toEqual(['buyer@millstory.in', 'store@millstory.in'])

  // invalid entry rejects the whole update
  const bad = await pm().patch('/api/admin/scheduling-config').send({ poNotifyEmails: ['nope'] })
  expect(bad.status).toBe(400)
  expect(bad.body.error).toBe('invalid_emails')

  // non-plant-manager cannot touch admin config
  const denied = await as({ roles: ['inventory_manager'], orgId }).patch('/api/admin/scheduling-config').send({ poNotifyEmails: ['x@y.com'] })
  expect(denied.status).toBe(403)
})
