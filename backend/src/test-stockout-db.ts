import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeRawMaterial, makePoDraft } from './test/http'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import { computeCoverage } from './services/stockoutForecastDb'

const now = new Date('2026-07-12T00:00:00Z')

test('flags a grain shortfall from an open PO line', async () => {
  await connectDB()
  const orgId = 'so-db-1'
  // Raw wheat: red floor 0, on-hand 100 kg (one receipt)
  const wheat = await makeRawMaterial(orgId, { name: 'Sharbati Wheat', varietyKey: 'sharbati', category: 'grain', leadTimeDays: 5, redThreshold: 0 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 100, reason: 'receipt', createdBy: 'seed' })
  // Recipe: sharbati milled, yield 1.0, single-grain via rawMaterialId
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', yieldPct: 1, rawMaterialId: wheat._id, updatedBy: 'seed' })
  // Open PO: 300 units × 1kg = 300 kg finished → needs 300 kg wheat, only 100 on hand → short 200
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-77', dispatchTargetDate: new Date('2026-07-14T00:00:00Z'), poExpiryDate: new Date('2026-07-20T00:00:00Z'),
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, grainVariety: 'sharbati', productLabel: 'Sharbati 1kg', productionMode: 'in_house' }],
  })

  const { materials, pos } = await computeCoverage(orgId, now)
  const wheatRow = materials.find(r => r.inputId === String(wheat._id))!
  assert.ok(wheatRow, 'wheat row present')
  assert.equal(wheatRow.category, 'grain')
  assert.equal(wheatRow.status, 'short')
  assert.equal(wheatRow.shortfall, 200)
  assert.deepEqual(wheatRow.shortedPos, ['PO-77'])

  const po = pos.find(p => p.poNumber === 'PO-77')!
  assert.ok(po, 'PO row present')
  assert.equal(po.fulfillable, false)
  assert.equal(po.dueDate, new Date('2026-07-14T00:00:00Z').toISOString())
})

test('expired POs are excluded from demand', async () => {
  await connectDB()
  const orgId = 'so-db-2'
  const wheat = await makeRawMaterial(orgId, { varietyKey: 'sharbati', category: 'grain', leadTimeDays: 5, redThreshold: 0 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 100, reason: 'receipt', createdBy: 'seed' })
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', yieldPct: 1, rawMaterialId: wheat._id, updatedBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-OLD', dispatchTargetDate: new Date('2026-07-05T00:00:00Z'), poExpiryDate: new Date('2026-07-10T00:00:00Z'), // expired before now
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, grainVariety: 'sharbati', productLabel: 'X', productionMode: 'in_house' }],
  })
  const { materials, pos } = await computeCoverage(orgId, now)
  assert.equal(materials.find(r => r.inputId === String(wheat._id))!.status, 'ok') // no live demand
  assert.equal(pos.length, 0)
})
