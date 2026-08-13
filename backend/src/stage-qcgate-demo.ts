import mongoose from 'mongoose'
import dotenv from 'dotenv'
import ProductionJob from './models/ProductionJob'
import { createTasksForJob } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'
import { assignShortId } from './services/shortId'

dotenv.config()

// One-off: stage a throwaway job parked at the terminal Pack card (packer_box_and_carton) so a PACKER
// can see/test the folded QC gate — release checks + Metal-Detection CCP live on the Pack card now
// (Phase 2B; no separate QM QC-Gate task on new jobs). Delete the job after testing (PO delete /
// reset-org).
//   npx ts-node src/stage-qcgate-demo.ts <orgSlug> [variety]
const ORG = process.argv[2] || 'millstory-demo'
const VARIETY = process.argv[3] || 'sharbati'

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)
  const shortId = await assignShortId(ORG, VARIETY)
  const job = await ProductionJob.create({
    shortId, orgId: ORG, product: `${VARIETY} Atta (QC-Gate test)`, productCategory: 'flour',
    qty: 100, unit: 'kg', grainVariety: VARIETY, productionMode: 'in_house',
    packSizeGrams: 1000, targetUnits: 100, packForm: 'pouch',
    deliveryDeadline: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    poNumber: 'QC-TEST', clientName: 'QC Gate Test', createdBy: 'stage-qcgate',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  await stageJobToStep(job._id.toString(), 'packer_box_and_carton', 'ready')
  console.log(`Staged ${shortId} (${VARIETY}) at the Pack card (folded QC) in org ${ORG}. Log in as packer → My Tasks.`)
  console.log(`Job id: ${job._id} — delete after testing.`)
  await mongoose.disconnect()
}
main().catch((e) => { console.error(e); process.exit(1) })
