import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import { recordInwarding } from './services/rawInwarding'

test('recordInwarding persists unitCost onto the lot', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: 'qa', name: 'Wheat Sharbati', varietyKey: 'wheat', createdBy: 'qa' })
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 500, unitCost: 32.5, qc: { result: 'pass' } })
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.unitCost, 32.5)
})
