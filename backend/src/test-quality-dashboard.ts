import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { orderQuality, lotInspectionStatus, teamPerformance, openQualityFlags } from './services/qualityDashboard'
import { flagInfo, isQualityFlag, isExternalFlag, FLAG_TAXONOMY } from './constants/flagTaxonomy'
import { emitFlag } from './services/flags'
import QualitySpec from './models/QualitySpec'
import GrainLot from './models/GrainLot'
import RawMaterial from './models/RawMaterial'
import { makeOrg, makeJob, makeTask } from './test/http'

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })
const ago = (d: number) => new Date(Date.now() - d * 86_400_000)

// ── flag taxonomy: allowlist, never blocklist ─────────────────────────────────────────────────────

test('an UNREGISTERED flag type is internal and operational — a new type can never leak', () => {
  expect(flagInfo('vendor_dispute')).toEqual({ class: 'operations', external: false })
  expect(isExternalFlag('vendor_dispute')).toBe(false)
  expect(isQualityFlag('vendor_dispute')).toBe(false)
})

test('quality flags are classified, operational ones are not external', () => {
  expect(isQualityFlag('qc_hold')).toBe(true)
  expect(isExternalFlag('qc_hold')).toBe(true)
  expect(isQualityFlag('dispatch_overdue')).toBe(false)
  expect(isExternalFlag('stock_discrepancy')).toBe(false)
})

test('an internal-only quality flag is quality-class but NOT external', () => {
  // The not-tested digest is our own integrity signal; a customer has no use for it.
  expect(isQualityFlag('qc_not_tested_digest')).toBe(true)
  expect(isExternalFlag('qc_not_tested_digest')).toBe(false)
})

test('every registered entry has both fields set', () => {
  for (const [type, e] of Object.entries(FLAG_TAXONOMY)) {
    expect(typeof e.external, type).toBe('boolean')
    expect(['quality', 'operations']).toContain(e.class)
  }
})

// ── batch checkpoints ─────────────────────────────────────────────────────────────────────────────

async function jobWithChecks(overrides: Record<string, unknown> = {}) {
  const job = await makeJob(orgId, { grainVariety: 'sharbati', poNumber: 'SO-1043', isTest: false, ...overrides })
  await makeTask(orgId, {
    jobId: job._id, taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager',
    status: 'done', assignedToName: 'Vedika', completedAt: new Date(),
    completionData: { moisture: 12.4, ash: 0.81, result: 'pass', overrideNote: 'customer accepts 0.85' },
  })
  await makeTask(orgId, {
    jobId: job._id, taskType: 'qm_qc_gate_2', roleRequired: 'quality_manager',
    status: 'done', assignedToName: 'Vedika', completedAt: new Date(), completionData: { result: 'pass' },
  })
  return job
}

test('a batch reports its checkpoints separately, in production order', async () => {
  await jobWithChecks()
  const orders = await orderQuality(orgId, ago(30))
  const batch = orders[0].batches[0]
  expect(batch.checkpoints.map(c => c.taskType))
    .toEqual(['qm_flour_moisture_test', 'qm_qc_gate_2'])
  expect(batch.checkpoints[0].performedByName).toBe('Vedika')
})

test('out-of-spec is attributed to the checkpoint it happened at', async () => {
  await QualitySpec.create({
    orgId, stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'sharbati',
    parameter: 'ash', max: 0.7, needsReview: false,
  })
  await jobWithChecks()
  const batch = (await orderQuality(orgId, ago(30)))[0].batches[0]
  const gate = batch.checkpoints.find(c => c.taskType === 'qm_flour_moisture_test')!
  expect(gate.outOfSpecCount).toBe(1)
  expect(gate.readings.find(r => r.parameter === 'ash')!.conformance).toBe('out')
  expect(batch.checkpoints.find(c => c.taskType === 'qm_qc_gate_2')!.outOfSpecCount).toBe(0)
  expect(batch.hasOverride).toBe(true)
})

test('with no reviewed spec nothing is judged out of spec', async () => {
  await jobWithChecks()
  const batch = (await orderQuality(orgId, ago(30)))[0].batches[0]
  expect(batch.outOfSpecCount).toBe(0)
})

test('an UNREVIEWED spec does not mark a batch out of spec', async () => {
  await QualitySpec.create({
    orgId, stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'sharbati',
    parameter: 'ash', max: 0.7, needsReview: true,
  })
  await jobWithChecks()
  expect((await orderQuality(orgId, ago(30)))[0].batches[0].outOfSpecCount).toBe(0)
})

test('batches group under their sales order, and orders roll up trouble', async () => {
  await QualitySpec.create({
    orgId, stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'sharbati',
    parameter: 'ash', max: 0.7, needsReview: false,
  })
  await jobWithChecks()
  await jobWithChecks()
  const orders = await orderQuality(orgId, ago(30))
  expect(orders.length).toBe(1)
  expect(orders[0].soCode).toBe('SO-1043')
  expect(orders[0].batches.length).toBe(2)
  expect(orders[0].outOfSpecBatches).toBe(2)
})

test('a job with no order number gets its own bucket rather than being dropped', async () => {
  await jobWithChecks({ poNumber: '' })
  const orders = await orderQuality(orgId, ago(30))
  expect(orders[0].soCode).toMatch(/^\(no order\)/)
})

test('there is no test-data flag on jobs to filter by (documents current reality)', async () => {
  // CLAUDE.md claims ProductionJob.isTest exists and defaults true. It does not — the field is absent
  // from the schema, so a value set here is stripped by mongoose and the job appears like any other.
  // Asserted so this test fails loudly if the field is ever reintroduced.
  await jobWithChecks({ isTest: true })
  const orders = await orderQuality(orgId, ago(30))
  expect(orders.length).toBe(1)
})

// ── lots ──────────────────────────────────────────────────────────────────────────────────────────

test('awaiting lots report their age; inspected ones do not', async () => {
  const mat = await RawMaterial.create({ orgId, name: 'Sharbati Wheat', varietyKey: 'sharbati', category: 'grain', unit: 'kg', createdBy: 't' })
  await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'L-1', qtyReceived: 500, status: 'quarantined', receivedAt: ago(3), receivedBy: 't' })
  await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'L-2', qtyReceived: 500, status: 'open', receivedAt: ago(5), receivedBy: 't', qc: { moisture: 11.6, result: 'pass' }, inspectedByName: 'Vedika' })
  const lots = await lotInspectionStatus(orgId)
  expect(lots.find(l => l.lotId === 'L-1')!.awaitingDays).toBe(3)
  expect(lots.find(l => l.lotId === 'L-2')!.awaitingDays).toBeNull()
  expect(lots.find(l => l.lotId === 'L-2')!.inspectedByName).toBe('Vedika')
})

test('intermediate (additive) lots are included — inspection covers grain AND intermediate goods', async () => {
  const add = await RawMaterial.create({ orgId, name: 'Turmeric', varietyKey: 'turmeric', category: 'additive', unit: 'kg', createdBy: 't' })
  await GrainLot.create({ orgId, rawMaterialId: add._id, lotId: 'A-1', qtyReceived: 10, status: 'quarantined', receivedAt: ago(1), receivedBy: 't' })
  const row = (await lotInspectionStatus(orgId)).find(l => l.lotId === 'A-1')
  expect(row).toBeTruthy()
  expect(row!.category).toBe('additive')
  expect(row!.awaitingDays).toBe(1)
})

// ── team ──────────────────────────────────────────────────────────────────────────────────────────

test('team performance counts expected vs done vs pending per person', async () => {
  const job = await makeJob(orgId, { isTest: false })
  await makeTask(orgId, { jobId: job._id, taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', status: 'done', assignedToName: 'Vedika', completedAt: new Date(), createdAt: ago(1) })
  await makeTask(orgId, { jobId: job._id, taskType: 'qm_qc_gate_2', roleRequired: 'quality_manager', status: 'ready', assignedToName: 'Vedika', createdAt: ago(1) })
  const { rows, total } = await teamPerformance(orgId, ago(30))
  const v = rows.find(r => r.person === 'Vedika')!
  expect(v.expected).toBe(2)
  expect(v.completed).toBe(1)
  expect(v.pending).toBe(1)
  expect(total.expected).toBe(2)
})

test('a task open longer than a day counts as overdue', async () => {
  const job = await makeJob(orgId, { isTest: false })
  await makeTask(orgId, { jobId: job._id, taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', status: 'ready', assignedToName: 'Vedika', createdAt: ago(3) })
  const { rows } = await teamPerformance(orgId, ago(30))
  expect(rows.find(r => r.person === 'Vedika')!.overdue).toBe(1)
})

// ── flags ─────────────────────────────────────────────────────────────────────────────────────────

test('only quality-class flags reach the dashboard', async () => {
  await emitFlag({ orgId, type: 'qc_hold', message: 'held', source: 'quality_gate', severity: 'critical' })
  await emitFlag({ orgId, type: 'dispatch_overdue', message: 'late', source: 'dispatch' })
  const flags = await openQualityFlags(orgId)
  expect(flags.map((f: any) => f.type)).toEqual(['qc_hold'])
})
