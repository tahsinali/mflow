import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

// The Raw and Intermediate pages each see only their own half, so the server must refuse a variety key
// already used in the other category (cinnamon-powder was created twice on 2026-11-03).
test('POST /raw-materials refuses a variety key that exists in any category', async () => {
  const pm = () => as({ roles: ['plant_manager'], orgId })
  const a = await pm().post('/api/raw-materials').send({ name: 'Cinnamon powder', varietyKey: 'cinnamon-powder', category: 'grain' })
  expect(a.status).toBe(200)
  const b = await pm().post('/api/raw-materials').send({ name: 'Cinnamon powder', varietyKey: 'cinnamon-powder', category: 'additive' })
  expect(b.status).toBe(409)
  expect(b.body.error).toBe('variety_key_exists')
})
