import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as } from './test/http'

// L2 route-contract test: role gate on GET /raw-materials/lots.
// Proves quality_manager is allowed (regression for grain-inspection 403 bug) and
// that a role NOT in READ_ROLES is still blocked.

beforeAll(async () => {
  await connectDB()
})

const qmUser    = { roles: ['quality_manager'],  orgId: 'qa-lots-role', uid: 'qm-lots-1' }
const millerUser = { roles: ['miller'],           orgId: 'qa-lots-role', uid: 'miller-lots-1' }

describe('GET /api/raw-materials/lots — role gate', () => {
  it('quality_manager → 200 (not 403)', async () => {
    const res = await as(qmUser).get('/api/raw-materials/lots')
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('items')
  })

  it('miller (not in READ_ROLES) → 403', async () => {
    const res = await as(millerUser).get('/api/raw-materials/lots')
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('forbidden')
  })
})
