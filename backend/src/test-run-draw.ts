import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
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
