import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { as, makeRawMaterial, makeOrg } from './test/http'

// A blend is a PACKER task and the blend form reads /raw-materials/lots + / to pick additive lots.
// Packers were denied (403) → the form saw no lots → every ingredient falsely read "no lot in stock".
// Floor roles must be able to read stock + lots, with money fields stripped.

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function seedAdditiveLot() {
  const mat = await makeRawMaterial(orgId, { name: 'Asafoetida', varietyKey: 'hing', category: 'additive', unitCost: 900 })
  const lot = await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-HI-9', qtyReceived: 3, status: 'open', receivedBy: 'seed', unitCost: 900 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-HI-9', delta: 0.15, reason: 'receipt', createdBy: 'seed' })
  return { mat, lot }
}

test('packer can read lots (sees the additive lot) but not its cost', async () => {
  const { mat } = await seedAdditiveLot()
  const res = await as({ roles: ['packer'], orgId }).get('/api/raw-materials/lots?status=open')
  expect(res.status).toBe(200)
  const lot = res.body.items.find((l: { rawMaterialId: string }) => String(l.rawMaterialId) === String(mat._id))
  expect(lot).toBeTruthy()
  expect(lot.remaining).toBeCloseTo(0.15)
  expect(lot.unitCost).toBeUndefined() // money stripped for floor
})

test('packer can read raw stock names but not cost; managers still see cost', async () => {
  await seedAdditiveLot()
  const floor = await as({ roles: ['packer'], orgId }).get('/api/raw-materials?category=additive')
  expect(floor.status).toBe(200)
  expect(floor.body.items[0].name).toBe('Asafoetida')
  expect(floor.body.items[0].unitCost).toBeUndefined()

  const mgr = await as({ roles: ['inventory_manager'], orgId }).get('/api/raw-materials?category=additive')
  expect(mgr.body.items[0].unitCost).toBe(900)
})
