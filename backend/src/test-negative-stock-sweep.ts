import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import SystemFlag from './models/SystemFlag'
import { runInventorySweep } from './services/inventorySweep'

test('a material driven negative raises one negative_stock flag; resolves when back >= 0', async () => {
  await connectDB()
  const orgId = 'neg-stock'
  const m = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'Pouch', tracking: 'manual', createdBy: 'qa' } as any)
  // net -20 on hand
  await MaterialLedger.create({ orgId, materialId: m._id, delta: 30, reason: 'stock_in', createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: m._id, delta: -50, reason: 'consumption', createdBy: 'qa' })

  await runInventorySweep(orgId)
  let flags = await SystemFlag.find({ orgId, type: 'negative_stock', status: 'open', 'payload.refId': String(m._id) })
  assert.equal(flags.length, 1)
  assert.equal(flags[0].get('severity'), 'warning')

  await runInventorySweep(orgId) // idempotent
  flags = await SystemFlag.find({ orgId, type: 'negative_stock', status: 'open', 'payload.refId': String(m._id) })
  assert.equal(flags.length, 1)

  // bring it positive → resolves
  await MaterialLedger.create({ orgId, materialId: m._id, delta: 40, reason: 'stock_in', createdBy: 'qa' })
  await runInventorySweep(orgId)
  const open = await SystemFlag.find({ orgId, type: 'negative_stock', status: 'open', 'payload.refId': String(m._id) })
  assert.equal(open.length, 0)
})
