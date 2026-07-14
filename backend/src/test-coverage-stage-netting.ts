import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makePoDraft, makeJob } from './test/http'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import PackTally from './models/PackTally'
import { computeCoverage } from './services/stockoutForecastDb'

const now = new Date('2026-07-12T00:00:00Z')

// A front label is consumed at CODING, not packing. So a unit that's coded-but-not-packed has already
// had its label deducted from on-hand and must NOT still count as "needs a label". Netting by packed
// (the old behaviour) would double-count those and over-state the shortfall.
test('front label demand is netted by CODED units, not packed', async () => {
  await connectDB()
  const orgId = 'cov-stage-1'
  const label = await PackingMaterial.create({ orgId, name: 'Front Label X', category: 'front_label', tracking: 'derived', redThreshold: 0, leadTimeDays: 2, active: true, createdBy: 'seed' })
  await MaterialLedger.create({ orgId, materialId: label._id, delta: 0, reason: 'receipt', createdBy: 'seed' }) // on-hand 0
  await MaterialBom.create({ orgId, productSku: 'SKU-STG', lines: [{ materialId: label._id, qty: 1, isDefault: true }], updatedBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-STG', dispatchTargetDate: new Date('2026-07-14T00:00:00Z'), poExpiryDate: new Date('2026-07-20T00:00:00Z'),
    lines: [{ clientSku: 'SKU-STG', qty: 100, packSizeGrams: 100, productLabel: 'X', productionMode: 'repack' }],
  })
  // Job: 70 coded (labels applied), only 30 packed.
  const job = await makeJob(orgId, { clientSku: 'SKU-STG', packedUnits: 30, product: 'X' })
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_code_all_pouches', count: 70, addedBy: 'seed' })

  const { materials } = await computeCoverage(orgId, now)
  const row = materials.find(r => r.inputId === String(label._id))!
  // Netted by coded (70) → 30 still need a label. (Old packed-netting would have said 70.)
  assert.equal(row.committed, 30)
  assert.equal(row.shortfall, 30)
})
