import { beforeAll, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SystemFlag from './models/SystemFlag'
import { consumeDeclaredForRun } from './services/rawConsumption'
import { makeRawMaterial, makeJob, makeTask } from './test/http'

const ORG = 'org-run-draw'
beforeAll(async () => { await connectDB() })

it('draws qty across declared lots FIFO, one consumption row per lot', async () => {
  const raw = await makeRawMaterial(ORG, { varietyKey: 'turmeric', category: 'other' })
  for (const [lotId, qty, at] of [['L-OLD', 200, '2026-06-01'], ['L-NEW', 300, '2026-06-10']] as const) {
    await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId, qtyReceived: qty, receivedAt: new Date(at), receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId, delta: qty, reason: 'receipt', createdBy: 'seed' })
  }
  const job = await makeJob(ORG, { productionMode: 'repack' })
  await makeTask(ORG, { jobId: job._id, taskType: 'qm_incoming_goods_check', status: 'done',
    completionData: { declaredLots: [{ lotId: 'L-OLD', rawMaterialId: String(raw._id) }, { lotId: 'L-NEW', rawMaterialId: String(raw._id) }] } })

  const debits = await consumeDeclaredForRun(ORG, String(job._id), 250, 'u')
  expect(debits).toEqual([{ lotId: 'L-OLD', kg: 200 }, { lotId: 'L-NEW', kg: 50 }])
  expect(await RawMaterialLedger.countDocuments({ orgId: ORG, jobId: job._id, reason: 'consumption' })).toBe(2)
})

it('raises a discrepancy flag when last declared lot is overdrawn', async () => {
  const ORG2 = 'org-run-draw-short'
  const raw2 = await makeRawMaterial(ORG2, { varietyKey: 'cumin', category: 'other' })
  for (const [lotId, qty, at] of [['L-BIG', 100, '2026-06-01'], ['L-SMALL', 50, '2026-06-10']] as const) {
    await GrainLot.create({ orgId: ORG2, rawMaterialId: raw2._id, lotId, qtyReceived: qty, receivedAt: new Date(at), receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG2, rawMaterialId: raw2._id, lotId, delta: qty, reason: 'receipt', createdBy: 'seed' })
  }
  const job2 = await makeJob(ORG2, { productionMode: 'repack' })
  await makeTask(ORG2, { jobId: job2._id, taskType: 'qm_incoming_goods_check', status: 'done',
    completionData: { declaredLots: [{ lotId: 'L-BIG', rawMaterialId: String(raw2._id) }, { lotId: 'L-SMALL', rawMaterialId: String(raw2._id) }] } })

  // lots total 150 kg; draw 200 — last lot (L-SMALL, 50 kg) must absorb the 100 kg shortfall
  const debits = await consumeDeclaredForRun(ORG2, String(job2._id), 200, 'u')
  expect(debits).toEqual([{ lotId: 'L-BIG', kg: 100 }, { lotId: 'L-SMALL', kg: 100 }])

  // last lot's consumption row is 100 drawn from a 50 kg lot → net balance goes negative
  const lastRow = await RawMaterialLedger.findOne({ orgId: ORG2, lotId: 'L-SMALL', reason: 'consumption' })
  expect(lastRow?.delta).toBe(-100)

  // a stock_discrepancy flag must have been raised
  const flagCount = await SystemFlag.countDocuments({ orgId: ORG2, type: 'stock_discrepancy' })
  expect(flagCount).toBe(1)
})
