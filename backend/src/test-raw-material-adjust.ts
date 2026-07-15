import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeRawMaterial, makeOrg } from './test/http'

// POST /raw-materials/:id/adjust — material-level stock adjustment. The point of this endpoint is that
// it works for a material with NO lot yet (the old flow could only adjust an existing lot), seeding a
// per-material adjustment lot so on-hand can be set/corrected for any defined item.

let orgId: string
const mgr = () => as({ roles: ['inventory_manager'], orgId })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('gated to inventory roles (packer denied)', async () => {
  const m = await makeRawMaterial(orgId, { category: 'additive', name: 'Turmeric' })
  expectDenied(await as({ roles: ['packer'], orgId }).post(`/api/raw-materials/${m._id}/adjust`).send({ delta: 5, reason: 'found_stock' }))
})

test('adjusting a material with NO lot seeds on-hand', async () => {
  const m = await makeRawMaterial(orgId, { category: 'additive', name: 'Chilli Powder' })
  // no lot exists — old lot-based adjust could not touch this
  const r = await mgr().post(`/api/raw-materials/${m._id}/adjust`).send({ delta: 25, reason: 'found_stock' })
  expect(r.status).toBe(200)
  const list = await mgr().get('/api/raw-materials?category=additive')
  const row = list.body.items.find((i: { _id: string }) => i._id === String(m._id))
  expect(row.onHand).toBe(25)
  // a second adjustment accumulates (and can go down)
  await mgr().post(`/api/raw-materials/${m._id}/adjust`).send({ delta: -10, reason: 'lost_stock' })
  const list2 = await mgr().get('/api/raw-materials?category=additive')
  expect(list2.body.items.find((i: { _id: string }) => i._id === String(m._id)).onHand).toBe(15)
})

test('rejects an unknown reason and a zero delta', async () => {
  const m = await makeRawMaterial(orgId, { category: 'other', name: 'Cumin' })
  expect((await mgr().post(`/api/raw-materials/${m._id}/adjust`).send({ delta: 5, reason: 'nope' })).status).toBe(400)
  expect((await mgr().post(`/api/raw-materials/${m._id}/adjust`).send({ delta: 0, reason: 'found_stock' })).status).toBe(400)
})
