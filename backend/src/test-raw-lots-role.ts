import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as } from './test/http'

// L2 route-contract test: role gate on GET /raw-materials/lots.
// quality_manager is allowed (regression for grain-inspection 403 bug); floor production roles
// (miller/siever/packer) are now allowed too — their task forms pick lots to consume — while a
// non-stock role stays blocked.

beforeAll(async () => {
  await connectDB()
})

const qmUser     = { roles: ['quality_manager'], orgId: 'qa-lots-role', uid: 'qm-lots-1' }
const millerUser = { roles: ['miller'],          orgId: 'qa-lots-role', uid: 'miller-lots-1' }
const analystUser = { roles: ['analyst'],         orgId: 'qa-lots-role', uid: 'analyst-lots-1' }

describe('GET /api/raw-materials/lots — role gate', () => {
  it('quality_manager → 200 (not 403)', async () => {
    const res = await as(qmUser).get('/api/raw-materials/lots')
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('items')
  })

  it('miller (floor role, consumes lots) → 200', async () => {
    const res = await as(millerUser).get('/api/raw-materials/lots')
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('items')
  })

  it('analyst (not a stock role) → 403', async () => {
    const res = await as(analystUser).get('/api/raw-materials/lots')
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('forbidden')
  })
})
