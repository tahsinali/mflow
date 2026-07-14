import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeRawMaterial, makePoDraft } from './test/http'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import { computeCoverageFlags } from './services/coverageFlags'

const now = new Date('2026-07-12T00:00:00Z')

test('emits a critical, read-only flag per unfulfillable PO', async () => {
  await connectDB()
  const orgId = 'cov-flags-1'
  const wheat = await makeRawMaterial(orgId, { name: 'Sharbati Wheat', varietyKey: 'sharbati', category: 'grain', leadTimeDays: 5, redThreshold: 0 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 100, reason: 'receipt', createdBy: 'seed' })
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', yieldPct: 1, rawMaterialId: wheat._id, updatedBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-77', dispatchTargetDate: new Date('2026-07-14T00:00:00Z'), poExpiryDate: new Date('2026-07-20T00:00:00Z'),
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, grainVariety: 'sharbati', productLabel: 'Sharbati 1kg', productionMode: 'in_house' }],
  })

  const flags = await computeCoverageFlags(orgId, now)
  assert.equal(flags.length, 1)
  const f = flags[0]
  assert.equal(f._id, 'coverage:PO-77')
  assert.equal(f.severity, 'critical')
  assert.equal(f.type, 'po_uncoverable')
  assert.equal(f.derived, true)
  assert.match(f.message, /PO-77 can't be filled from stock/)
  assert.match(f.message, /short 200/)
})

test('no flags when all firm orders are coverable', async () => {
  await connectDB()
  const orgId = 'cov-flags-2'
  const wheat = await makeRawMaterial(orgId, { varietyKey: 'sharbati', category: 'grain', leadTimeDays: 5, redThreshold: 0 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 5000, reason: 'receipt', createdBy: 'seed' })
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', yieldPct: 1, rawMaterialId: wheat._id, updatedBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-88', dispatchTargetDate: new Date('2026-07-14T00:00:00Z'), poExpiryDate: new Date('2026-07-20T00:00:00Z'),
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, grainVariety: 'sharbati', productLabel: 'Sharbati 1kg', productionMode: 'in_house' }],
  })
  const flags = await computeCoverageFlags(orgId, now)
  assert.equal(flags.length, 0)
})
