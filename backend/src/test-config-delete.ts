import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import ProductConfig from './models/ProductConfig'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, makeRawMaterial, makeJob } from './test/http'

// Delete support on the three config catalogues. Each guards against orphaning live data:
//  - raw material → deactivates (keeps stock/recipe history) when referenced, else hard-deletes
//  - product config & SKU mapping (no soft-delete field) → 409 in_use when referenced, force overrides

const ORG = 'org-cfg-del'
const inv = { roles: ['inventory_manager'], orgId: ORG, uid: 'u-inv' }
const ops = { roles: ['ops_manager'], orgId: ORG, uid: 'u-ops' }
const miller = { roles: ['miller'], orgId: ORG }

beforeAll(async () => { await connectDB() })

describe('DELETE /raw-materials/:id', () => {
  it('rejects a non-manager role (403)', async () => {
    const m = await makeRawMaterial(ORG, { varietyKey: 'rmrole' })
    const res = await as(miller).delete(`/api/raw-materials/${m._id}`)
    expect(res.status).toBe(403)
  })

  it('hard-deletes an unreferenced raw material', async () => {
    const m = await makeRawMaterial(ORG, { varietyKey: 'rmclean' })
    const res = await as(inv).delete(`/api/raw-materials/${m._id}`)
    expect(res.status).toBe(200)
    expect(res.body.deleted).toBe(true)
    expect(await RawMaterial.findById(m._id).lean()).toBeNull()
  })

  it('deactivates (not deletes) a raw material referenced by a product recipe', async () => {
    const m = await makeRawMaterial(ORG, { varietyKey: 'rmused' })
    await ProductConfig.create({ orgId: ORG, productKey: 'usesrm', kgPerDrum: 70, rawMaterialId: m._id, updatedBy: 'seed' })
    const res = await as(inv).delete(`/api/raw-materials/${m._id}`)
    expect(res.status).toBe(200)
    expect(res.body.deleted).toBe(false)
    expect(res.body.deactivated).toBe(true)
    const reloaded = await RawMaterial.findById(m._id).lean()
    expect(reloaded!.active).toBe(false) // preserved, just inactive
  })
})

describe('DELETE /product-config/:productKey', () => {
  it('hard-deletes an unreferenced product config', async () => {
    await ProductConfig.create({ orgId: ORG, productKey: 'pcclean', kgPerDrum: 70, updatedBy: 'seed' })
    const res = await as(ops).delete(`/api/product-config/pcclean`)
    expect(res.status).toBe(200)
    expect(await ProductConfig.findOne({ orgId: ORG, productKey: 'pcclean' }).lean()).toBeNull()
  })

  it('blocks 409 in_use when a SKU mapping references it, then force-deletes', async () => {
    await ProductConfig.create({ orgId: ORG, productKey: 'pcused', kgPerDrum: 70, updatedBy: 'seed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'SKU-PC', grainVariety: 'pcused', productLabel: 'Test Label' })

    const blocked = await as(ops).delete(`/api/product-config/pcused`)
    expect(blocked.status).toBe(409)
    expect(blocked.body.error).toBe('in_use')
    expect(await ProductConfig.findOne({ orgId: ORG, productKey: 'pcused' }).lean()).not.toBeNull()

    const forced = await as(ops).delete(`/api/product-config/pcused?force=true`)
    expect(forced.status).toBe(200)
    expect(await ProductConfig.findOne({ orgId: ORG, productKey: 'pcused' }).lean()).toBeNull()
  })
})

describe('DELETE /sku-catalog/:id', () => {
  it('hard-deletes an unreferenced SKU mapping', async () => {
    const map = await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'SKU-CLEAN', grainVariety: 'ragi', productLabel: 'Test Label' })
    const res = await as(ops).delete(`/api/sku-catalog/${map._id}`)
    expect(res.status).toBe(200)
    expect(await ClientSkuMapping.findById(map._id).lean()).toBeNull()
  })

  it('blocks 409 in_use when a job references the clientSku, then force-deletes', async () => {
    const map = await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'SKU-USED', grainVariety: 'ragi', productLabel: 'Test Label' })
    await makeJob(ORG, { clientSku: 'SKU-USED' })

    const blocked = await as(ops).delete(`/api/sku-catalog/${map._id}`)
    expect(blocked.status).toBe(409)
    expect(blocked.body.error).toBe('in_use')

    const forced = await as(ops).delete(`/api/sku-catalog/${map._id}?force=true`)
    expect(forced.status).toBe(200)
    expect(await ClientSkuMapping.findById(map._id).lean()).toBeNull()
  })
})
