import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Vendor from './models/Vendor'
import Consumable from './models/Consumable'
import { as, expectDenied, makeOrg } from './test/http'

// STANDALONE consumables inventory: define items, run the shared PO approval flow (kind='consumable'),
// receive into ConsumableLedger, and adjust stock manually. No job auto-deduction.

let orgId: string
let vendorId: string
const sup = () => as({ roles: ['supervisor'], orgId })
const mgr = () => as({ roles: ['plant_manager'], orgId })

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg()
  vendorId = String((await Vendor.create({ orgId, name: 'PPE Traders', createdBy: 'seed' }))._id)
})

test('view + define is gated to supervisor/managers (packer denied)', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/consumables'))
  expectDenied(await as({ roles: ['packer'], orgId }).post('/api/consumables').send({ name: 'Face mask' }))
})

test('define a consumable — defaults GST 18, starts at 0 on-hand', async () => {
  const created = await sup().post('/api/consumables').send({ name: 'Face mask', unit: 'pieces' })
  expect(created.status).toBe(200)
  const list = await sup().get('/api/consumables')
  expect(list.status).toBe(200)
  expect(list.body.items).toHaveLength(1)
  const item = list.body.items[0]
  expect(item.name).toBe('Face mask')
  expect(item.gstRate).toBe(18)
  expect(item.onHand).toBe(0)
  expect(item.status).toBe('out')
})

test('full PO flow raises on-hand; manual adjust draws it down', async () => {
  const c = await mgr().post('/api/consumables').send({ name: 'Hairnet', amberThreshold: 20, redThreshold: 10 })
  const consumableId = c.body.id

  // supervisor raises → adhoc lands straight in pending_approval (a non-approver's create IS the raise)
  const po = await sup().post('/api/consumables/po/adhoc').send({
    vendorId, lines: [{ materialId: consumableId, qtyOrdered: 100, estUnitCost: 5, gstRate: 18 }],
  })
  expect(po.status).toBe(200)
  expect(po.body.status).toBe('pending_approval')
  const poId = po.body.id

  // manager approves + receives 60
  expect((await mgr().post(`/api/consumables/po/${poId}/approve`)).status).toBe(200)
  const recv = await mgr().post(`/api/consumables/po/${poId}/receive`).send({ received: [{ index: 0, qty: 60 }], receiptPhotos: ['https://storage.googleapis.com/receipt.jpg'] })
  expect(recv.status).toBe(200)
  expect(recv.body.status).toBe('partially_received')

  let item = (await mgr().get('/api/consumables')).body.items.find((i: any) => i._id === consumableId)
  expect(item.onHand).toBe(60)
  expect(item.status).toBe('ok') // 60 > amber 20

  // log usage of 45 → 15 left, which is at/below amber(20) but above red(10)
  const adj = await sup().post(`/api/consumables/${consumableId}/adjust`).send({ delta: -45, note: 'used on floor' })
  expect(adj.status).toBe(200)
  expect(adj.body.onHand).toBe(15)
  item = (await mgr().get('/api/consumables')).body.items.find((i: any) => i._id === consumableId)
  expect(item.onHand).toBe(15)
  expect(item.status).toBe('amber')
})

test('approval requires a manager — supervisor cannot approve', async () => {
  const c = await mgr().post('/api/consumables').send({ name: 'Gloves' })
  const po = await sup().post('/api/consumables/po/adhoc').send({ vendorId, lines: [{ materialId: c.body.id, qtyOrdered: 10, estUnitCost: 2 }] })
  expect(po.body.status).toBe('pending_approval')
  expectDenied(await sup().post(`/api/consumables/po/${po.body.id}/approve`))
})

test('an approver\'s adhoc create stays a draft (they stage, then approve)', async () => {
  const c = await mgr().post('/api/consumables').send({ name: 'Sanitizer' })
  const po = await mgr().post('/api/consumables/po/adhoc').send({ vendorId, lines: [{ materialId: c.body.id, qtyOrdered: 5, estUnitCost: 3 }] })
  expect(po.status).toBe(200)
  expect(po.body.status).toBe('draft')
})

test('tenant isolation — another org sees no consumables', async () => {
  await mgr().post('/api/consumables').send({ name: 'Apron' })
  const other = await makeOrg()
  const res = await as({ roles: ['plant_manager'], orgId: other }).get('/api/consumables')
  expect(res.status).toBe(200)
  expect(res.body.items).toHaveLength(0)
})
