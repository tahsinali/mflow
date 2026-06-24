import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { DEMO_ORG } from './demo/seedDemo'
import { anon, as, expectDenied } from './test/http'

// L2 route-contract tests for the admin reset-demo flow — the model "irreversible" route. The suite
// locks: (1) it is plant_manager-only, and (2) it can never be triggered by a real org. (The
// pilot/live-mode + test-data-purge admin flows were removed.)

const ORG_A = 'org-a'
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
const supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a' }

beforeAll(async () => {
  await connectDB()
})

describe('admin reset-demo — auth gates', () => {
  it('rejects unauthenticated reset-demo with 401', async () => {
    const res = await anon().post('/api/admin/reset-demo')
    expect(res.status).toBe(401)
  })

  it('rejects reset-demo by supervisor (403)', async () => {
    const res = await as(supA).post('/api/admin/reset-demo')
    expectDenied(res, [403])
  })
})

describe('reset-demo — a real org can never trigger it', () => {
  it('blocks a real-org plant_manager with demo_org_only (403)', async () => {
    expect(ORG_A).not.toBe(DEMO_ORG) // guard premise
    const res = await as(pmA).post('/api/admin/reset-demo')
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('demo_org_only') // the second gate, not the role gate
  })
})
