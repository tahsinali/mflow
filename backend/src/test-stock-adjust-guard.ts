import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeJob } from './test/http'

// POST /api/stock/adjustments adjusts the MILLED FLOUR pool. Repack/outsourced varieties don't live
// there (their stock is in the raw-material ledger), so the route must reject them — closing the
// free-text write hole that let phantom flour-pool balances appear for repack products like guntur.
const ORG = 'org-adjustguard'
const mgr = { roles: ['plant_manager'], orgId: ORG, uid: 'mgr-ag' }

const adjust = (grainVariety: string) =>
  as(mgr).post('/api/stock/adjustments').send({ grainVariety, deltaKg: 75, reason: 'data_correction' })

beforeAll(async () => { await connectDB() })

describe('stock adjustment milled-only guard', () => {
  it('rejects a repack variety with 400 variety_not_milled', async () => {
    await makeJob(ORG, { grainVariety: 'guntur-chilli', productionMode: 'repack', shortId: 'AG-GU' })
    const res = await adjust('guntur-chilli')
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('variety_not_milled')
  })

  it('rejects an outsourced variety too', async () => {
    await makeJob(ORG, { grainVariety: 'makhana', productionMode: 'outsourced', shortId: 'AG-MK' })
    const res = await adjust('makhana')
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('variety_not_milled')
  })

  it('accepts an in-house milled variety', async () => {
    await makeJob(ORG, { grainVariety: 'sharbati', productionMode: 'in_house', shortId: 'AG-SH' })
    const res = await adjust('sharbati')
    expect(res.status).toBe(200)
    expect(res.body.grainVariety).toBe('sharbati')
  })
})
