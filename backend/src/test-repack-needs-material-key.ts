import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { determineLine } from './services/skuDetermination'
import ClientSkuMapping from './models/ClientSkuMapping'
import SystemFlag from './models/SystemFlag'

const ORG = 'org-repack-key'
beforeAll(async () => { await connectDB() })

// Force a confirmed repack mapping so determineLine takes the fast path with a known grainVariety.
async function seedMapping(grainVariety: string | null) {
  await ClientSkuMapping.create({
    orgId: ORG, clientGstin: 'G1', clientSku: 'HAL-100', productLabel: 'Haldi 100g',
    productionMode: 'repack', grainVariety, status: 'confirmed',
  })
}

describe('determineLine — repack SKU missing material key', () => {
  beforeEach(async () => {
    await Promise.all([ClientSkuMapping.deleteMany({ orgId: ORG }), SystemFlag.deleteMany({ orgId: ORG })])
  })

  it('flags a repack SKU whose grainVariety is null', async () => {
    await seedMapping(null)
    await determineLine(ORG, 'G1', 'Acme', 'HAL-100', 'Haldi 100g pouch')
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'needs_material_key', 'payload.clientSku': 'HAL-100' })
    expect(flag).toBeTruthy()
  })

  it('does NOT flag a repack SKU that has a grainVariety', async () => {
    await seedMapping('haldi')
    await determineLine(ORG, 'G1', 'Acme', 'HAL-100', 'Haldi 100g pouch')
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'needs_material_key' })).toBe(0)
  })
})
