import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import MaterialPO from './models/MaterialPO'
import { anon, as, makeMaterialPo, makePoDraft, makeRawMaterial } from './test/http'

// L2 route-contract tests for the raw-material PO routes — the exact surface where two cross-tenant
// IDORs shipped to prod (2026-06-22, fixed in this base). These lock the security invariants at the
// HTTP boundary so a regression fails CI instead of leaking another tenant's data.

const ORG_A = 'org-a'
const ORG_B = 'org-b'
const invA = { roles: ['inventory_manager'], orgId: ORG_A, uid: 'uid-a' }
const invB = { roles: ['inventory_manager'], orgId: ORG_B, uid: 'uid-b' }
const millerA = { roles: ['miller'], orgId: ORG_A }
const pmA = { roles: ['plant_manager'], orgId: ORG_A }

beforeAll(async () => {
  await connectDB()
})

describe('raw-material PO routes — auth & role gating', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const res = await anon().get('/api/raw-materials/po')
    expect(res.status).toBe(401)
  })

  it('rejects an authenticated caller without an allowed role with 403', async () => {
    const res = await as(millerA).get('/api/raw-materials/po')
    expect(res.status).toBe(403)
  })

  it('allows an inventory_manager to list their own org POs (200)', async () => {
    await makeMaterialPo(ORG_A)
    const res = await as(invA).get('/api/raw-materials/po')
    expect(res.status).toBe(200)
    expect(res.body.pos).toHaveLength(1)
  })
})

describe('raw-material PO routes — multi-tenant isolation', () => {
  it('does not leak org B POs into org A list (tenant-scoped query)', async () => {
    await makeMaterialPo(ORG_A)
    await makeMaterialPo(ORG_B)
    const res = await as(invA).get('/api/raw-materials/po')
    expect(res.status).toBe(200)
    expect(res.body.pos).toHaveLength(1)
    expect(res.body.pos.every((p: { orgId: string }) => p.orgId === ORG_A)).toBe(true)
  })

  it('org A cannot mutate org B PO via PATCH (denied + unchanged)', async () => {
    const poB = await makeMaterialPo(ORG_B, { lines: [] })
    const res = await as(invA).patch(`/api/raw-materials/po/${poB._id}`).send({ lines: [{ materialId: 'aaaaaaaaaaaaaaaaaaaaaaaa', qtyOrdered: 9 }] })
    expect(res.status).not.toBe(200) // denied (handler collapses cross-org miss into 409 raw_po_locked)
    const reloaded = await MaterialPO.findById(poB._id).lean()
    expect(reloaded!.lines).toHaveLength(0) // org B PO untouched
  })

  it('org A cannot retrieve org B PO PDF (no document streamed)', async () => {
    const poB = await makeMaterialPo(ORG_B, { status: 'approved' })
    const res = await as(invA).get(`/api/raw-materials/po/${poB._id}/pdf`)
    expect(res.status).not.toBe(200)
    expect(res.headers['content-type'] ?? '').not.toMatch(/pdf/)
  })

  it('PATCH cannot inject another org material into PO lines (the line-level IDOR guard)', async () => {
    const poA = await makeMaterialPo(ORG_A, { lines: [] })
    const matB = await makeRawMaterial(ORG_B)
    const res = await as(invA)
      .patch(`/api/raw-materials/po/${poA._id}`)
      .send({ lines: [{ materialId: String(matB._id), qtyOrdered: 5 }] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_value')
    const reloaded = await MaterialPO.findById(poA._id).lean()
    expect(reloaded!.lines).toHaveLength(0) // foreign material never persisted
  })
})

describe('raw-material routes — body field allowlist (no mass-assignment)', () => {
  it('derives orgId/createdBy from token claims, ignoring spoofed body fields', async () => {
    const res = await as(invA).post('/api/raw-materials').send({
      name: 'Spoof Grain', varietyKey: 'spoof',
      orgId: ORG_B, createdBy: 'attacker', isTest: true, // all must be ignored
    })
    expect(res.status).toBe(200)
    const created = await RawMaterial.findById(res.body.id).lean()
    expect(created!.orgId).toBe(ORG_A) // from res.locals, not body
    expect(created!.createdBy).toBe('uid-a') // from res.locals.uid, not body
  })
})

describe('PoDraft routes — multi-tenant isolation (clean 404 reference)', () => {
  it('org A cannot read org B PO draft (404)', async () => {
    const draftB = await makePoDraft(ORG_B)
    const res = await as(pmA).get(`/api/po/${draftB._id}`)
    expect(res.status).toBe(404)
  })
})
