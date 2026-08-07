// Throwaway diagnostic (read-only): why did SH-29/30/31 get no Trial PSD task?
// For each job, prints the four fields that decide which task-graph template was used
// (productionMode / millingOnly / ProductConfig.productType) plus whether a
// qm_trial_psd_check row exists and, if so, its status — to split the buckets:
//   - blend / outsourced / repack  -> template has no milling stage -> task never created
//   - in_house milled              -> task should exist (bug if missing)
//   - created but 'locked'         -> exists, gated behind miller_milling starting
// Run: cd backend && npx ts-node src/check-trial-psd.ts
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import mongoose from 'mongoose'

const SHORT_IDS = ['SH-29', 'SH-30', 'SH-31']

function templateFor(mode: string, millingOnly: boolean, productType?: string): string {
  if (millingOnly) return 'millingOnlyWorkflow'
  if (productType === 'blend') return 'blendWorkflow'
  if (mode === 'outsourced') return 'outsourcedWorkflow'
  if (mode === 'repack') return 'repackWorkflow'
  return 'flourWorkflow'
}

async function main() {
  await connectDB()

  for (const sid of SHORT_IDS) {
    console.log(`\n================  ${sid}  ================`)
    // shortId is stored uppercase (e.g. "SH-29"); match case-insensitively, exact.
    const job = await ProductionJob.findOne({ shortId: new RegExp(`^${sid}$`, 'i') })
    if (!job) { console.log('  (no job with this shortId)'); continue }

    const orgId = job.get('orgId')
    const grainVariety = job.get('grainVariety')
    const mode = (job.get('productionMode') as string) ?? (job.get('outsourced') ? 'outsourced' : 'in_house')
    const millingOnly = !!job.get('millingOnly')

    const pcfg = grainVariety
      ? await ProductConfig.findOne({ orgId, productKey: grainVariety })
      : null
    const productType = pcfg?.get('productType') as string | undefined

    const trial = await Task.findOne({ jobId: job._id, taskType: 'qm_trial_psd_check' })
    const milling = await Task.findOne({ jobId: job._id, taskType: 'miller_milling' })

    const expectedTemplate = templateFor(mode, millingOnly, productType)
    const shouldHaveTrial = expectedTemplate === 'flourWorkflow' || expectedTemplate === 'millingOnlyWorkflow'

    console.log(`  product         : ${job.get('product')}`)
    console.log(`  grainVariety    : ${grainVariety ?? '(none)'}`)
    console.log(`  productionMode  : ${mode}`)
    console.log(`  millingOnly     : ${millingOnly}`)
    console.log(`  ProductConfig   : ${pcfg ? `productType=${productType}` : '(no ProductConfig for this variety)'}`)
    console.log(`  deliveryDeadline: ${job.get('deliveryDeadline')?.toISOString?.() ?? job.get('deliveryDeadline')}`)
    console.log(`  → template used : ${expectedTemplate}  (trial PSD in template? ${shouldHaveTrial ? 'YES' : 'NO'})`)
    console.log(`  trial PSD task  : ${trial ? `EXISTS, status=${trial.get('status')}` : 'NOT PRESENT'}`)
    console.log(`  miller_milling  : ${milling ? `status=${milling.get('status')}` : 'NOT PRESENT'}`)

    // Verdict
    let verdict: string
    if (!trial && !shouldHaveTrial) {
      verdict = `EXPECTED — job used ${expectedTemplate}, which has no milling stage, so no Trial PSD task is ever created.`
    } else if (!trial && shouldHaveTrial) {
      verdict = `ANOMALY — job resolves to ${expectedTemplate} (should include Trial PSD) yet no row exists. Investigate.`
    } else if (trial && trial.get('status') === 'locked') {
      verdict = `CREATED BUT LOCKED — row exists but is gated behind miller_milling starting (status ${milling?.get('status') ?? 'n/a'}); it never surfaced in the QM queue.`
    } else {
      verdict = `Trial PSD task exists (status=${trial!.get('status')}).`
    }
    console.log(`  VERDICT         : ${verdict}`)
  }

  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
