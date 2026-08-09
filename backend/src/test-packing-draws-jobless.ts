import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import SubLot from './models/SubLot'
import Task from './models/Task'
import ProductionJob from './models/ProductionJob'
import { evaluateTask } from './services/availability'

// Task 13: regression proof that a packing job can draw job-less, plan-produced flour with ZERO change
// to the availability gate. Task 2 made computeStock pool job-less SubLots by their own `variety` field
// (see services/stock.ts: "prefer the lot's own `variety`... job-less lots have no job to join"), and
// evaluateTask (availability.ts) has gated packing on computeStock()[variety].qcPassedOnHand since before
// this feature. So a released, job-less production lot must already be drawable by a packing job with no
// code change here — if the positive assertion below fails, the fix belongs in Task 2's pool logic
// (computeStock), never in availability.ts.

beforeEach(async () => { await connectDB() })

let lotSeq = 0
// A released, job-less SubLot — the plan-driven output of a production run once QM has cleared it
// (mirrors the end state of POST /production/qc/release in test-production-qc.ts, but written directly
// since this test only cares about the pool state, not the release flow itself).
async function seedReleasedProductionLot(orgId: string, variety: string, opts: { flourKg: number; plannedForDay: string }) {
  const index = lotSeq++
  return SubLot.create({
    orgId, index, variety, kg: opts.flourKg, chokerKg: 0, quality: 'normal',
    plannedForDay: opts.plannedForDay, qcPassed: true, status: 'released',
    releasedBy: 'u-quality_manager', releasedAt: new Date(), createdBy: 'qa',
  })
}

// A pending (not yet QC-released), job-less SubLot — flour that physically exists but hasn't cleared
// the moisture gate, so it must NOT be drawable.
async function seedPendingProductionLot(orgId: string, variety: string, opts: { flourKg: number; plannedForDay: string }) {
  const index = lotSeq++
  return SubLot.create({
    orgId, index, variety, kg: opts.flourKg, chokerKg: 0, quality: 'normal',
    plannedForDay: opts.plannedForDay, qcPassed: false, status: 'pending', createdBy: 'qa',
  })
}

// A held (QM-rejected), job-less SubLot — explicitly kept out of the pool.
async function seedHeldProductionLot(orgId: string, variety: string, opts: { flourKg: number; plannedForDay: string }) {
  const index = lotSeq++
  return SubLot.create({
    orgId, index, variety, kg: opts.flourKg, chokerKg: 0, quality: 'normal',
    plannedForDay: opts.plannedForDay, qcPassed: false, status: 'held', holdReason: 'moisture high', createdBy: 'qa',
  })
}

// A normal in-house packing job — no clientSku/BOM needed, since this proof only exercises the flour
// draw input (packing-material inputs are skipped when there's no clientSku).
async function seedFlourJob(orgId: string, opts: { grainVariety: string; packSizeGrams: number; targetUnits: number }) {
  return ProductionJob.create({
    orgId, product: opts.grainVariety, productCategory: 'flour', qty: opts.targetUnits,
    grainVariety: opts.grainVariety, packSizeGrams: opts.packSizeGrams, targetUnits: opts.targetUnits,
    productionMode: 'in_house', deliveryDeadline: new Date('2026-08-15'), createdBy: 'qa',
  })
}

// Mirrors evaluateTask's own isFlourDrawStep selection (availability.ts:147-148): fill is the draw step
// for in-flight jobs that have one; otherwise the terminal Pack card is the draw step for new-graph jobs.
// A freshly-seeded job with no Task docs at all has no fill task, so this resolves to the Pack card.
async function jobFillStep(orgId: string, job: { _id: unknown }): Promise<string> {
  const hasFillTask = await Task.exists({ orgId, jobId: job._id as any, taskType: 'packer_fill_pouches' })
  return hasFillTask ? 'packer_fill_pouches' : 'packer_box_and_carton'
}

test('packing draws job-less, plan-produced flour with no availability-gate change', async () => {
  const orgId = 'test-draw-org'
  // 980 kg released, job-less Sharbati flour in the pool — no ProductionJob ever produced this lot.
  await seedReleasedProductionLot(orgId, 'sharbati', { flourKg: 980, plannedForDay: '2026-08-09' })

  const job = await seedFlourJob(orgId, { grainVariety: 'sharbati', packSizeGrams: 1000, targetUnits: 500 })
  const gateStep = await jobFillStep(orgId, job)
  expect(gateStep).toBe('packer_box_and_carton') // no fill task exists for this new-graph job

  const res = await evaluateTask(orgId, job, gateStep)
  // 980 kg / 1kg-per-unit = 980 units of capacity, well above the 500-unit target — packing is fully
  // unblocked purely from the job-less plan-produced pool.
  expect(res.maxUnits).toBeGreaterThan(0)
  expect(res.maxUnits).toBe(980)
  expect(res.shortages).toEqual([])
})

test('packing stays blocked when the only flour on hand is un-released (pending/held), proving the gate still respects QC state', async () => {
  const orgId = 'test-draw-org-blocked'
  await seedPendingProductionLot(orgId, 'sharbati', { flourKg: 980, plannedForDay: '2026-08-09' })
  await seedHeldProductionLot(orgId, 'sharbati', { flourKg: 300, plannedForDay: '2026-08-09' })

  const job = await seedFlourJob(orgId, { grainVariety: 'sharbati', packSizeGrams: 1000, targetUnits: 500 })
  const gateStep = await jobFillStep(orgId, job)

  const res = await evaluateTask(orgId, job, gateStep)
  expect(res.maxUnits).toBeLessThanOrEqual(0)
  expect(res.shortages.length).toBeGreaterThan(0)
})
