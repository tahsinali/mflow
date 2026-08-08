import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import MillRun from './models/MillRun'
import SubLot from './models/SubLot'
import { completeMergedRun, completeTask } from './services/taskEngine'

// Pooled single-reading QM checks. A consolidated per-variety run mills/sieves the WHOLE pool under
// the lead. The trial PSD (off milling) and the IG QC moisture test (off sieving) each read the SHARED
// pooled flour, so the QM does ONE reading on the lead and the pooled siblings inherit it — never a
// redundant per-sibling card. Before this, siblings' trial PSD stayed locked for the whole milling run
// (invisible), and siblings' IG QC surfaced as a redundant CCP card flagging zero sub-lots.
const ORG = 'millstory-bangalore'
const VARIETY = 'pooled-qm-test-variety'
const TAG = 'test-pooled-qm-checks'

async function makeJob(label: string, qty: number): Promise<any> {
  return ProductionJob.create({
    orgId: ORG, product: `${VARIETY} (${label})`, productCategory: 'flour', qty, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: VARIETY,
    productionMode: 'in_house', createdBy: TAG,
  })
}

async function mkTask(jobId: unknown, taskType: string, role: string, seq: number, status: string, extra: Record<string, unknown> = {}): Promise<any> {
  return Task.create({ orgId: ORG, jobId, taskType, roleRequired: role, sequence: seq, status, dependsOn: [], ...extra } as any)
}

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  const ids = jobs.map(j => j._id)
  await Task.deleteMany({ jobId: { $in: ids } })
  await MillRun.deleteMany({ jobId: { $in: ids } })
  await SubLot.deleteMany({ jobId: { $in: ids } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
}

test('milling: pooled sibling Trial PSD auto-completes (merged), inheriting the lead reading', async () => {
  await connectDB()
  await cleanup()

  const lead = await makeJob('lead', 300)
  const sib = await makeJob('sibling', 700)
  const leadMill = await mkTask(lead._id, 'miller_milling', 'miller', 1, 'in_progress', { assignedTo: 'u1', assignedToName: 'U1', startedAt: new Date() })
  await mkTask(sib._id, 'miller_milling', 'miller', 1, 'ready')
  // Lead's trial PSD was done by the QM during milling; sibling's stayed locked (the bug).
  await mkTask(lead._id, 'qm_trial_psd_check', 'quality_manager', 2, 'done', { startsAfter: 'miller_milling', completionData: { handFeel: 'fine' } })
  await mkTask(sib._id, 'qm_trial_psd_check', 'quality_manager', 2, 'locked', { startsAfter: 'miller_milling' })
  await MillRun.create({ orgId: ORG, jobId: lead._id, equipmentId: lead._id, millNumber: 1, status: 'done', hopperLoads: [{ kg: 1000 }], createdBy: TAG })

  await completeMergedRun(leadMill._id.toString(), { milledTotalKg: 1000, method: 'milling_host' }, 'u1', 'U1', [String(lead._id), String(sib._id)])

  const sibPsd = await Task.findOne({ jobId: sib._id, taskType: 'qm_trial_psd_check' })
  assert.equal(sibPsd!.get('status'), 'done', 'sibling trial PSD auto-completed at merged milling completion')
  const cd = sibPsd!.get('completionData') as Record<string, unknown>
  assert.equal(cd.merged, true, 'sibling trial PSD marked merged')
  assert.equal(cd.leadJobId, String(lead._id), 'sibling trial PSD points at the pool lead')
  assert.equal(cd.handFeel, 'fine', 'sibling inherits the lead reading')
  await cleanup()
})

test('sieve: pooled sibling IG QC is re-locked (kept out of the QM queue); lead IG QC surfaces', async () => {
  await connectDB()
  await cleanup()

  const lead = await makeJob('lead', 300)
  const sib = await makeJob('sibling', 700)
  const leadSieve = await mkTask(lead._id, 'siever_sieve_run', 'siever', 1, 'in_progress', { assignedTo: 'u1', assignedToName: 'U1', startedAt: new Date() })
  const sibSieve = await mkTask(sib._id, 'siever_sieve_run', 'siever', 1, 'ready')
  const leadMoist = await mkTask(lead._id, 'qm_flour_moisture_test', 'quality_manager', 2, 'locked', { dependsOn: [leadSieve._id] })
  await mkTask(sib._id, 'qm_flour_moisture_test', 'quality_manager', 2, 'locked', { dependsOn: [sibSieve._id] })

  await completeMergedRun(leadSieve._id.toString(), { moisturePct: 12, result: 'pass' }, 'u1', 'U1', [String(lead._id), String(sib._id)])

  const leadM = await Task.findById(leadMoist._id)
  const sibM = await Task.findOne({ jobId: sib._id, taskType: 'qm_flour_moisture_test' })
  assert.equal(leadM!.get('status'), 'ready', 'lead IG QC surfaces to the QM')
  assert.equal(sibM!.get('status'), 'locked', 'sibling IG QC stays out of the QM queue (re-locked)')
  const sibSieveDone = await Task.findOne({ jobId: sib._id, taskType: 'siever_sieve_run' })
  assert.equal((sibSieveDone!.get('completionData') as any).leadJobId, String(lead._id), 'sibling sieve tagged with the pool lead')
  await cleanup()
})

test('IG QC pass: lead moisture PASS resolves pooled siblings (done, merged); pool QC-passed', async () => {
  await connectDB()
  await cleanup()

  const lead = await makeJob('lead', 300)
  const sib = await makeJob('sibling', 700)
  const leadSieve = await mkTask(lead._id, 'siever_sieve_run', 'siever', 1, 'in_progress', { assignedTo: 'u1', assignedToName: 'U1', startedAt: new Date() })
  const sibSieve = await mkTask(sib._id, 'siever_sieve_run', 'siever', 1, 'ready')
  const leadMoist = await mkTask(lead._id, 'qm_flour_moisture_test', 'quality_manager', 2, 'locked', { dependsOn: [leadSieve._id] })
  await mkTask(sib._id, 'qm_flour_moisture_test', 'quality_manager', 2, 'locked', { dependsOn: [sibSieve._id] })
  // All pooled sub-lots live under the lead.
  await SubLot.create({ orgId: ORG, jobId: lead._id, index: 1, kg: 500, quality: 'normal', qcPassed: false, createdBy: TAG })

  await completeMergedRun(leadSieve._id.toString(), { moisturePct: 12 }, 'u1', 'U1', [String(lead._id), String(sib._id)])
  // QM picks up the (only) surfaced IG QC — the lead's — and passes it.
  await Task.findByIdAndUpdate(leadMoist._id, { status: 'in_progress', assignedTo: 'qm1', assignedToName: 'QM', startedAt: new Date() })
  await completeTask(leadMoist._id.toString(), { moisturePct: 12, result: 'pass' }, 'qm1', 'QM')

  const sibM = await Task.findOne({ jobId: sib._id, taskType: 'qm_flour_moisture_test' })
  assert.equal(sibM!.get('status'), 'done', 'sibling IG QC resolved done on lead PASS')
  assert.equal((sibM!.get('completionData') as any).merged, true, 'sibling IG QC marked merged')
  const lot = await SubLot.findOne({ jobId: lead._id })
  assert.equal(lot!.get('qcPassed'), true, 'lead reading QC-passed the shared pool')
  const sibJob = await ProductionJob.findById(sib._id)
  assert.notEqual(sibJob!.get('status'), 'qc_hold', 'sibling not quarantined on pass')
  await cleanup()
})

test('IG QC fail: lead moisture FAIL quarantines the whole pool (lead + siblings)', async () => {
  await connectDB()
  await cleanup()

  const lead = await makeJob('lead', 300)
  const sib = await makeJob('sibling', 700)
  const leadSieve = await mkTask(lead._id, 'siever_sieve_run', 'siever', 1, 'in_progress', { assignedTo: 'u1', assignedToName: 'U1', startedAt: new Date() })
  const sibSieve = await mkTask(sib._id, 'siever_sieve_run', 'siever', 1, 'ready')
  const leadMoist = await mkTask(lead._id, 'qm_flour_moisture_test', 'quality_manager', 2, 'locked', { dependsOn: [leadSieve._id] })
  await mkTask(sib._id, 'qm_flour_moisture_test', 'quality_manager', 2, 'locked', { dependsOn: [sibSieve._id] })

  await completeMergedRun(leadSieve._id.toString(), { moisturePct: 12 }, 'u1', 'U1', [String(lead._id), String(sib._id)])
  await Task.findByIdAndUpdate(leadMoist._id, { status: 'in_progress', assignedTo: 'qm1', assignedToName: 'QM', startedAt: new Date() })
  await completeTask(leadMoist._id.toString(), { moisturePct: 18, result: 'fail' }, 'qm1', 'QM')

  const leadJob = await ProductionJob.findById(lead._id)
  const sibJob = await ProductionJob.findById(sib._id)
  assert.equal(leadJob!.get('status'), 'qc_hold', 'lead quarantined on fail')
  assert.equal(sibJob!.get('status'), 'qc_hold', 'pooled sibling quarantined on fail')
  await cleanup()
})
