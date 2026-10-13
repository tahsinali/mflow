import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import { dispatchedToPo, dispatchedTotalByJob, isPoClosed, refreshJobDispatchState, validateDispatchLines } from './services/dispatchOps'

const ORG = 'disp-ops-test'

test('dispatchedToPo + dispatchedTotalByJob + isPoClosed', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: 100 })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 30 }] })
  const toPo = await dispatchedToPo(ORG, 'PO-A', 'G1')
  expect(toPo.get('S1')).toBe(30)
  const byJob = await dispatchedTotalByJob(ORG, [String(job._id)])
  expect(byJob.get(String(job._id))).toBe(30)
  expect(await isPoClosed(ORG, 'PO-A', 'G1')).toBe(false)
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 100, orderedValue: 0, dispatchedUnits: 30, dispatchedValue: 0, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
  expect(await isPoClosed(ORG, 'PO-A', 'G1')).toBe(true)
})

test('dispatchedToPo attributes each line to its job PO — a consolidated (multi-PO) challan does not over-credit', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const mk = (po: string, packed: number) => ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: po, clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: packed })
  const jobA = await mk('PO-A', 100)
  const jobB = await mk('PO-B', 100)
  // ONE consolidated challan spanning both POs, both lines the SAME SKU. Naive summing would credit
  // BOTH POs with 30+50=80; correct attribution gives each PO only its own job's units.
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A', 'PO-B'], status: 'dispatched', createdBy: 'seed', lines: [
    { jobId: jobA._id, clientSku: 'S1', dispatchedUnits: 30 },
    { jobId: jobB._id, clientSku: 'S1', dispatchedUnits: 50 },
  ] })
  expect((await dispatchedToPo(ORG, 'PO-A', 'G1')).get('S1')).toBe(30)
  expect((await dispatchedToPo(ORG, 'PO-B', 'G1')).get('S1')).toBe(50)
})

test('dispatchedToPo COUNTS a job-less line on a single-PO challan (and never crashes on the ObjectId cast)', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: 100 })
  // recognizeDispatchFromGrn books a late-recorded shipment as a job-LESS line (jobId: null), inserted via
  // the raw driver to bypass the `required` validator. Mirror that here — .create() would reject it. Such a
  // line must not crash dispatchedToPo when its "null" jobId reaches the ObjectId `$in` cast.
  await Challan.collection.insertOne({
    orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', createdBy: 'seed',
    lines: [
      { jobId: job._id, clientSku: 'S1', dispatchedUnits: 30 },
      { jobId: null, clientSku: 'S1', dispatchedUnits: 20 },
    ],
  } as any)
  const toPo = await dispatchedToPo(ORG, 'PO-A', 'G1')
  // Both count: 30 attributed via its job, 20 via the challan's own PO tag. The job-less line used to
  // be dropped, which was never right for a GRN-recognized line — those are goods the customer
  // actually received — and is now load-bearing: dispatchedToPo decides when a PO is fulfilled, and
  // most lines carry no job at all, so skipping them would leave every PO looking undelivered.
  expect(toPo.get('S1')).toBe(50)
})

test('dispatchedToPo will not credit a job-less line from a MULTI-PO challan to each PO it names', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // Legacy debris: one challan tagged with two POs. Its job-less line can't be attributed to either,
  // so it is counted for neither — crediting the full units to both is the one unsafe answer.
  await Challan.collection.insertOne({
    orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A', 'PO-B'], status: 'dispatched', createdBy: 'seed',
    lines: [{ jobId: null, clientSku: 'S1', dispatchedUnits: 40 }],
  } as any)
  expect((await dispatchedToPo(ORG, 'PO-A', 'G1')).get('S1') ?? 0).toBe(0)
  expect((await dispatchedToPo(ORG, 'PO-B', 'G1')).get('S1') ?? 0).toBe(0)
})

test('refreshJobDispatchState: partial until cumulative reaches packed, then dispatched', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', status: 'completed', packedUnits: 100, sourceAllocations: [{ poNumber: 'PO-A', units: 60 }, { poNumber: 'PO-B', units: 40 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 60 }] })
  await refreshJobDispatchState(ORG, String(job._id))
  expect((await ProductionJob.findById(job._id))!.get('dispatchState')).toBe('partially_dispatched')   // 60 of 100
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-B'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 40 }] })
  await refreshJobDispatchState(ORG, String(job._id))
  const j = await ProductionJob.findById(job._id)
  expect(j!.get('dispatchState')).toBe('dispatched')   // 100 of 100 cumulative
  expect(j!.get('status')).toBe('dispatched')
})

test('validateDispatchLines: per-PO over-order and per-JOB over-packed both caught', () => {
  // One job J1 (SKU S1) spread over PO-A (ordered-remaining 60) + PO-B (40); packed-remaining 100.
  const base = (po: string, entered: number, ro: number) => ({ jobId: 'J1', poNumber: po, clientSku: 'S1', entered, remainingOrdered: ro, remainingPacked: 100 })
  expect(validateDispatchLines([base('PO-A', 60, 60), base('PO-B', 40, 40)]).ok).toBe(true)         // exact
  expect(validateDispatchLines([base('PO-A', 70, 60), base('PO-B', 40, 40)]).violations[0].reason).toBe('over_ordered')  // PO-A over its order
  const over = validateDispatchLines([base('PO-A', 60, 60), base('PO-B', 50, 40)])                  // PO-B over order AND job total 110 > packed 100
  expect(over.ok).toBe(false)
  expect(over.violations.some(v => v.reason === 'over_packed')).toBe(true)
})

test('validateDispatchLines: two DIFFERENT jobs sharing a SKU each dispatch their own packed (no false over-packed)', () => {
  // The batch-dispatch bug: J1 and J2 are both SKU S1, each packed 95, each fully ordered on its own PO.
  // Cap 2 is per JOB, so 95 + 95 must NOT trip "over packed" (each job's 95 <= its own packed 95).
  const ln = (jobId: string, po: string, n: number) =>
    ({ jobId, poNumber: po, clientSku: 'S1', entered: n, remainingOrdered: n, remainingPacked: 95 })
  expect(validateDispatchLines([ln('J1', 'PO-1', 95), ln('J2', 'PO-2', 95)]).ok).toBe(true)
})

test('validateDispatchLines: sibling jobs on the SAME PO+SKU share ONE ordered budget (makeup child)', () => {
  // The over-ship bug: a makeup child inherits its parent's sourceAllocations, so parent J1 and child
  // J2 both serve PO-A/S1 and BOTH see the same remainingOrdered (294). Cap 1 used to check each line
  // on its own, so 294 + 294 = 588 shipped against a 294-unit order and passed. It must be SUMMED.
  const ln = (jobId: string, n: number) =>
    ({ jobId, poNumber: 'PO-A', clientSku: 'S1', entered: n, remainingOrdered: 294, remainingPacked: 400 })
  const over = validateDispatchLines([ln('J1', 294), ln('J2', 294)])
  expect(over.ok).toBe(false)
  const v = over.violations.find(x => x.reason === 'over_ordered')!
  expect(v.limit).toBe(294)
  expect(v.entered).toBe(588)          // reports the GROUP total, not one line
  expect(over.violations.filter(x => x.reason === 'over_ordered').length).toBe(1)   // one violation per PO+SKU
  // Splitting the same budget across the siblings is fine.
  expect(validateDispatchLines([ln('J1', 200), ln('J2', 94)]).ok).toBe(true)
  expect(validateDispatchLines([ln('J1', 200), ln('J2', 95)]).ok).toBe(false)
})
