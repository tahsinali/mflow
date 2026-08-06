import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { DEMO_ORG } from './demo/seedDemo'
import Organization from './models/Organization'
import { anon, as, expectDenied, makeOrg } from './test/http'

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

describe('scheduling-config — inbound GRN xlsxSenders must be a subset of the allowlist', () => {
  const ORG_IG = 'org-inbound-grn'
  const pm = { roles: ['plant_manager'], orgId: ORG_IG, uid: 'pm-ig' }
  const cfg = { enabled: false, address: 'grn@in.millstory.in' }

  it('rejects an xlsx sender that is not on the allowlist (400)', async () => {
    await makeOrg(ORG_IG)
    const res = await as(pm).patch('/api/admin/scheduling-config')
      .send({ inboundGrn: { ...cfg, allowedSenders: ['@acme.com'], xlsxSenders: ['@retailer.com'] } })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('xlsx_sender_not_allowlisted')
  })

  it('accepts and persists an xlsx sender that is on the allowlist', async () => {
    await makeOrg(ORG_IG)
    const res = await as(pm).patch('/api/admin/scheduling-config')
      .send({ inboundGrn: { ...cfg, allowedSenders: ['@acme.com', '@retailer.com'], xlsxSenders: ['@retailer.com'] } })
    expect(res.status).toBe(200)
    const org = await Organization.findOne({ slug: ORG_IG }).lean() as any
    expect(org.settings.inboundGrn.xlsxSenders).toEqual(['@retailer.com'])
  })
})
