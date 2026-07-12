import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as, expectDenied } from './test/http'

const orgId = 'dr-route'

test('denies roles without dashboard access', async () => {
  await connectDB()
  expectDenied(await as({ roles: ['packer'], orgId, uid: 'p' }).get('/api/daily-review'))
})

test('analyst gets 200 with no value block', async () => {
  await connectDB()
  const res = await as({ roles: ['analyst'], orgId, uid: 'a' }).get('/api/daily-review')
  assert.equal(res.status, 200)
  assert.equal(res.body.value, undefined)
  assert.ok(Array.isArray(res.body.production.throughput24h))
})

test('plant_manager gets 200 with value block', async () => {
  await connectDB()
  const res = await as({ roles: ['plant_manager'], orgId, uid: 'm' }).get('/api/daily-review')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.value, { currency: 'INR' })
})
