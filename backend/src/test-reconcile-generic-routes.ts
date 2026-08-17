import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import { as, expectDenied } from './test/http'

const ORG = 'rec-generic'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-1' }
const inv = { roles: ['inventory_manager'], orgId: ORG, uid: 'inv-1' }
const sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }
const packer = { roles: ['packer'], orgId: ORG, uid: 'packer-1' }

async function seedPacking() {
  const mat = await PackingMaterial.create({
    orgId: ORG, name: 'pouch', category: 'blank_pouch', unit: 'pcs', tracking: 'manual', createdBy: 'qa',
  } as any)
  await MaterialLedger.create({ orgId: ORG, materialId: mat._id, delta: 5000, reason: 'receipt', createdBy: 'qa' })
  return mat
}

beforeAll(async () => { await connectDB() })

describe('generic reconcile routes — auth + contract', () => {
  it('rejects a role with no stock-correction access (403)', async () => {
    const mat = await seedPacking()
    const res = await as(packer).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expectDenied(res, [403])
  })

  it('allows inventory_manager to preview (matches the deleted manual-adjust forms it replaces)', async () => {
    const mat = await seedPacking()
    const res = await as(inv).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(res.status).toBe(200)
  })

  it('allows supervisor to preview (widened uniformly across all categories, matching flour\'s old STOCK_ROLES gate)', async () => {
    const mat = await seedPacking()
    const res = await as(sup).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(res.status).toBe(200)
  })

  it('400s an unknown category', async () => {
    const res = await as(pm).post('/api/stock/reconcile/widgets/preview').send({ itemId: 'x', physicalQty: 1 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_category')
  })

  it('400s a negative physical count', async () => {
    const mat = await seedPacking()
    const res = await as(pm).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: -1 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_physical')
  })

  it('previews without writing, then commit applies', async () => {
    const mat = await seedPacking()
    const preview = await as(pm).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(preview.status).toBe(200)
    expect(preview.body.gap).toBe(200)
    expect(preview.body.correction).toBe(-200)
    let rows = await MaterialLedger.find({ orgId: ORG, materialId: mat._id }).lean()
    expect(rows.length).toBe(1)   // preview wrote nothing
    const commit = await as(pm).post('/api/stock/reconcile/packing/commit').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(commit.status).toBe(200)
    rows = await MaterialLedger.find({ orgId: ORG, materialId: mat._id }).lean()
    expect(rows.length).toBe(2)   // one adjustment row appended
  })
})
