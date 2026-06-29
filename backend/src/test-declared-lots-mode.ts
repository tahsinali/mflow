import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { declaredLotsForJob } from './services/rawConsumption'
import { makeJob, makeTask } from './test/http'
import mongoose from 'mongoose'

const ORG = 'org-declared-mode'
beforeAll(async () => { await connectDB() })

it('reads declared lots from the incoming-goods check (repack/outsourced)', async () => {
  const job = await makeJob(ORG, { productionMode: 'repack' })
  const rmId = new mongoose.Types.ObjectId().toString()
  await makeTask(ORG, { jobId: job._id, taskType: 'qm_incoming_goods_check', status: 'done',
    completionData: { declaredLots: [{ lotId: 'BULK-1', rawMaterialId: rmId }] } })
  const lots = await declaredLotsForJob(ORG, String(job._id))
  expect(lots).toEqual([{ lotId: 'BULK-1', rawMaterialId: rmId }])
})
