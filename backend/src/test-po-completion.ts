import { test } from 'vitest'
import assert from 'assert'
import { Types } from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import { maybeCompletePoByNumber, reopenPo, startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-completion'
const GST = 'G-QA'

// A PO closes when every ITEM on it has been delivered in full — ordered units vs dispatched units,
// per SKU. Nothing else. It does NOT close because the jobs behind it finished, and a job finishing
// short is not the PO's business: the order still owes those units until someone ships them or a
// manager closes the PO short by hand.
//
// This replaces an all-jobs-dispatched test. That rule closed a PO whenever every job had shipped
// whatever it happened to make, which auto-closed 43 live POs short of their ordered quantity
// (PO-117424: ordered 6900, delivered 5054). Jobs are no longer consulted at all.

const future = () => new Date(startOfTodayIST().getTime() + 5 * 864e5)

const reset = () => Promise.all([
  PoCloseout.deleteMany({ orgId: ORG }), PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }),
])

const mkJob = async (poNumber: string, clientSku: string, status = 'completed'): Promise<Types.ObjectId> =>
  (await ProductionJob.create({
  orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: future(),
  grainVariety: 'ragi', status: status as any, createdBy: 'qa', poNumber, clientGstin: GST, clientSku,
  sourceAllocations: [{ poNumber, clientGstin: GST, units: 1 }],
  }))._id as Types.ObjectId

const mkPo = (poNumber: string, lines: { clientSku: string; qty: number }[], jobIds: Types.ObjectId[]) => PoDraft.create({
  orgId: ORG, poNumber, clientGstin: GST, clientName: 'Acme', poExpiryDate: future(), status: 'created',
  createdJobIds: jobIds, createdBy: 'qa',
  lines: lines.map(l => ({ clientSku: l.clientSku, qty: l.qty, unitPrice: 10, gstRate: 5 })),
})

const ship = (poNumber: string, lines: { jobId: Types.ObjectId; clientSku: string; units: number }[]) => Challan.create({
  orgId: ORG, clientGstin: GST, clientName: 'Acme', poNumbers: [poNumber], status: 'dispatched',
  dispatchedAt: new Date(), createdBy: 'qa',
  lines: lines.map(l => ({ jobId: l.jobId, clientSku: l.clientSku, dispatchedUnits: l.units, unitSellPrice: 10 })),
})

const statusOf = async (id: Types.ObjectId) => (await PoDraft.findById(id))!.get('status')

test('a PO closes only when every item is delivered in full', async () => {
  await connectDB()
  await reset()

  const j1 = await mkJob('QA-1', 'S1')
  const j2 = await mkJob('QA-1', 'S2')
  const poId = (await mkPo('QA-1', [{ clientSku: 'S1', qty: 100 }, { clientSku: 'S2', qty: 50 }], [j1, j2]))._id as Types.ObjectId

  // Nothing shipped yet.
  await maybeCompletePoByNumber(ORG, 'QA-1', GST)
  assert.equal(await statusOf(poId), 'created', 'nothing delivered -> open')

  // One item delivered in full, the other untouched.
  await ship('QA-1', [{ jobId: j1, clientSku: 'S1', units: 100 }])
  await maybeCompletePoByNumber(ORG, 'QA-1', GST)
  assert.equal(await statusOf(poId), 'created', 'one item still owed -> open')

  // Second item part-delivered.
  await ship('QA-1', [{ jobId: j2, clientSku: 'S2', units: 30 }])
  await maybeCompletePoByNumber(ORG, 'QA-1', GST)
  assert.equal(await statusOf(poId), 'created', 'part-delivered item -> open')

  // Balance of the second item — now every item is whole.
  await ship('QA-1', [{ jobId: j2, clientSku: 'S2', units: 20 }])
  await maybeCompletePoByNumber(ORG, 'QA-1', GST)
  assert.equal(await statusOf(poId), 'completed', 'every item delivered -> closed')

  await reopenPo(ORG, String(poId), future(), 'qa')
  assert.equal(await statusOf(poId), 'created', 'reopen -> created')
})

// The regression that motivated this. A job that packs short and ships everything it packed used to
// read as "dispatched", which closed the PO. The customer is still short; the PO must stay open.
test('a job that shipped all it packed does NOT close a short PO', async () => {
  await connectDB()
  await reset()

  const j = await mkJob('QA-SHORT', 'S1', 'dispatched')
  await ProductionJob.findByIdAndUpdate(j, { targetUnits: 628, packedUnits: 251, shortfallUnits: 377 })
  const poId = (await mkPo('QA-SHORT', [{ clientSku: 'S1', qty: 628 }], [j]))._id as Types.ObjectId
  await ship('QA-SHORT', [{ jobId: j, clientSku: 'S1', units: 251 }])

  await maybeCompletePoByNumber(ORG, 'QA-SHORT', GST)
  assert.equal(await statusOf(poId), 'created', '251 of 628 delivered -> stays open')

  // ...and spawning a makeup child does NOT substitute for delivering. Units in production are not
  // units received; only shipping the balance closes the order.
  await ProductionJob.findByIdAndUpdate(j, { remainderJobId: j })
  await maybeCompletePoByNumber(ORG, 'QA-SHORT', GST)
  assert.equal(await statusOf(poId), 'created', 'makeup spawned is not delivery -> stays open')

  await ship('QA-SHORT', [{ jobId: j, clientSku: 'S1', units: 377 }])
  await maybeCompletePoByNumber(ORG, 'QA-SHORT', GST)
  assert.equal(await statusOf(poId), 'completed', 'balance delivered -> closed')
})

// Job status is not an input. A cancelled job behind a fully-delivered item cannot hold the PO open,
// and a live job behind an already-delivered item cannot either.
test('job status does not decide closure', async () => {
  await connectDB()
  await reset()

  const j = await mkJob('QA-JOBS', 'S1', 'cancelled')
  const poId = (await mkPo('QA-JOBS', [{ clientSku: 'S1', qty: 40 }], [j]))._id as Types.ObjectId
  await ship('QA-JOBS', [{ jobId: j, clientSku: 'S1', units: 40 }])

  await maybeCompletePoByNumber(ORG, 'QA-JOBS', GST)
  assert.equal(await statusOf(poId), 'completed', 'delivered in full, job cancelled -> closed')
})

// Over-delivery on one item never pays for a shortfall on another — the test is per item.
test('over-delivery on one item does not cover a shortfall on another', async () => {
  await connectDB()
  await reset()

  const j1 = await mkJob('QA-OVER', 'S1')
  const j2 = await mkJob('QA-OVER', 'S2')
  const poId = (await mkPo('QA-OVER', [{ clientSku: 'S1', qty: 10 }, { clientSku: 'S2', qty: 10 }], [j1, j2]))._id as Types.ObjectId
  await ship('QA-OVER', [{ jobId: j1, clientSku: 'S1', units: 25 }])

  await maybeCompletePoByNumber(ORG, 'QA-OVER', GST)
  assert.equal(await statusOf(poId), 'created', 'S1 over-shipped, S2 unshipped -> open')
})

// A PO with no priced lines has nothing to measure fulfilment against — never auto-close it. Those
// close by hand.
test('a PO with no ordered lines never auto-closes', async () => {
  await connectDB()
  await reset()

  const j = await mkJob('QA-NOLINES', 'S1')
  const poId = (await mkPo('QA-NOLINES', [], [j]))._id as Types.ObjectId
  await ship('QA-NOLINES', [{ jobId: j, clientSku: 'S1', units: 5 }])

  await maybeCompletePoByNumber(ORG, 'QA-NOLINES', GST)
  assert.equal(await statusOf(poId), 'created', 'no ordered lines -> never auto-closes')
})


// The trigger, not just the rule. The old job-keyed entry found the PO by jobId (createdJobIds), which a
// job-free dispatch can never satisfy — and /finalize's old loop ran over line jobIds, so for a
// job-free challan it ran zero times. Every unit delivered and the PO sat open forever. Caught in the
// dev environment, not by this suite, because every case above hands it a job.
test('a fully delivered PO with NO jobs anywhere still closes', async () => {
  await connectDB()
  await reset()

  // No ProductionJob, no createdJobIds — the shape the PO-driven dispatch flow actually produces.
  const poId = (await PoDraft.create({
    orgId: ORG, poNumber: 'QA-NOJOB', clientGstin: GST, clientName: 'Acme', poExpiryDate: future(),
    status: 'created', createdBy: 'qa', lines: [{ clientSku: 'S1', qty: 60, unitPrice: 10, gstRate: 5 }],
  }))._id as Types.ObjectId

  await Challan.create({
    orgId: ORG, clientGstin: GST, clientName: 'Acme', poNumbers: ['QA-NOJOB'], status: 'dispatched',
    dispatchedAt: new Date(), createdBy: 'qa',
    lines: [{ clientSku: 'S1', dispatchedUnits: 25, batchCode: 'B-1', unitSellPrice: 10 }],
  })
  await maybeCompletePoByNumber(ORG, 'QA-NOJOB', GST)
  assert.equal(await statusOf(poId), 'created', 'part delivered -> open')

  await Challan.create({
    orgId: ORG, clientGstin: GST, clientName: 'Acme', poNumbers: ['QA-NOJOB'], status: 'dispatched',
    dispatchedAt: new Date(), createdBy: 'qa',
    lines: [{ clientSku: 'S1', dispatchedUnits: 35, batchCode: 'B-2', unitSellPrice: 10 }],
  })
  await maybeCompletePoByNumber(ORG, 'QA-NOJOB', GST)
  assert.equal(await statusOf(poId), 'completed', 'every unit delivered across two shipments -> closed')
})

// Per PO, not per run, and not only on 'created' runs (Tahsin 2026-10-18: 36023910006131 shipped in full but sat open —
// its run was still in review and a sibling PO had shipped nothing). The run completes when its last PO closes.
test('a fully shipped PO closes on its own, even in a review run whose other PO has shipped nothing', async () => {
  await connectDB()
  await reset()
  const runId = (await PoDraft.create({
    orgId: ORG, poNumber: 'QA-R1 + QA-R2', clientGstin: GST, clientName: 'Acme', status: 'review', createdBy: 'qa',
    sourcePos: [
      { poNumber: 'QA-R1', clientGstin: GST, lines: [{ clientSku: 'S1', qty: 10, unitPrice: 10, gstRate: 5 }] },
      { poNumber: 'QA-R2', clientGstin: GST, lines: [{ clientSku: 'S1', qty: 10, unitPrice: 10, gstRate: 5 }] },
    ],
  }))._id as Types.ObjectId
  await Challan.create({ orgId: ORG, clientGstin: GST, clientName: 'Acme', poNumbers: ['QA-R1'], status: 'dispatched', dispatchedAt: new Date(), createdBy: 'qa',
    lines: [{ clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 10 }] })
  assert.equal(await maybeCompletePoByNumber(ORG, 'QA-R1', GST), true)
  assert.ok(await PoCloseout.exists({ orgId: ORG, poNumber: 'QA-R1' }), 'QA-R1 closed')
  assert.equal(await PoCloseout.exists({ orgId: ORG, poNumber: 'QA-R2' }), null, 'QA-R2 still open')
  assert.equal(await statusOf(runId), 'review', 'run stays open while QA-R2 is open')

  await Challan.create({ orgId: ORG, clientGstin: GST, clientName: 'Acme', poNumbers: ['QA-R2'], status: 'dispatched', dispatchedAt: new Date(), createdBy: 'qa',
    lines: [{ clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 10 }] })
  await maybeCompletePoByNumber(ORG, 'QA-R2', GST)
  assert.equal(await statusOf(runId), 'completed', 'last PO closed -> run completed')
  assert.equal((await PoDraft.findById(runId))!.get('statusBeforeClose'), 'review', 'remembers it was in review, for a reopen')
})
