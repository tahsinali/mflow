import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PackTally from './models/PackTally'
import Task from './models/Task'
import GrnReceipt from './models/GrnReceipt'
import { buildDemandFacts, factSignature } from './services/demandDashboard'
import { resolveRange } from './routes/demand'
import { startOfTodayIST, startOfMonthIST } from './services/poExpiry'

const ORG = 'demand-dash-test'
const NOW = new Date('2026-08-11T12:00:00Z')
const DAY = 864e5

async function wipe() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    Challan.deleteMany({ orgId: ORG }),
    PackTally.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }),
    GrnReceipt.deleteMany({ orgId: ORG }),
  ])
}

function tally(jobId: any, taskType: string, count: number) {
  return PackTally.create({ orgId: ORG, jobId, taskType, count, addedBy: 'seed' })
}
function gateTask(jobId: any, taskType: string, status: 'ready' | 'in_progress' | 'done') {
  return Task.create({ orgId: ORG, jobId, taskType, roleRequired: 'quality_manager', status, sequence: 26 })
}

function job(extra: Record<string, any>) {
  return ProductionJob.create({
    orgId: ORG, product: 'X', productCategory: 'flour', qty: 1, unit: 'kg',
    deliveryDeadline: new Date('2026-08-05'), createdBy: 'seed', ...extra,
  })
}
function dispatched(jobId: any, units: number) {
  return Challan.create({
    orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-136039'], status: 'dispatched', gstMode: 'inter',
    createdBy: 'seed', dispatchedAt: new Date('2026-08-04'),
    lines: [{ jobId, clientSku: 'SKU1', dispatchedUnits: units, unitSellPrice: 50, gstRate: 5 }],
  })
}

test('buildDemandFacts: short-close with cancelled makeup children (PO-136039 shape)', async () => {
  await connectDB(); await wipe()
  // 800 units of 1kg Sharbati; only 100 shipped; two makeup children cancelled.
  const root = await job({ status: 'completed', shortId: 'SH-16', packSizeGrams: 1000, targetUnits: 800, poNumber: 'PO-136039' })
  const c1 = await job({ status: 'cancelled', shortId: 'SH-16a', packSizeGrams: 1000, targetUnits: 650, parentJobId: root._id })
  const c2 = await job({ status: 'cancelled', shortId: 'SH-16b', packSizeGrams: 1000, targetUnits: 650, parentJobId: root._id })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-136039', clientName: 'Firstclub', clientGstin: 'G1', createdBy: 'seed',
    status: 'expired', dispatchTargetDate: new Date('2026-08-05'),
    lines: [{ clientSku: 'SKU1', qty: 800, packSizeGrams: 1000, productLabel: 'Sharbati Atta', jobId: root._id }],
    createdJobIds: [root._id, c1._id, c2._id],
  })
  await dispatched(root._id, 100)

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const f = facts.find(x => x.poNumbers.includes('PO-136039'))!
  expect(f.status).toBe('expired')
  expect(f.closeReason).toBe('expired')
  expect(f.closed).toBe(true)
  expect(f.dueStatus).toBe('past')       // target 05 Aug, now 11 Aug
  expect(f.soCode).toBe('FIH05')         // Firstclub → "FI", Aug (H), day 05
  expect(f.orderedUnits).toBe(800)
  expect(f.orderedKg).toBe(800)          // 800 * 1000g / 1000
  expect(f.deliveredUnits).toBe(100)
  expect(f.deliveredKg).toBe(100)
  expect(f.deliveredPct).toBe(13)        // round(100/800) = 12.5 → 13
  expect(f.lines).toHaveLength(1)
  expect(f.lines[0].fillPct).toBe(13)
  // Both makeup children present and cancelled.
  expect(f.makeupChildren.map(c => c.shortId).sort()).toEqual(['SH-16a', 'SH-16b'])
  expect(f.makeupChildren.every(c => c.status === 'cancelled')).toBe(true)
})

test('buildDemandFacts: multi-line with whole-SKU cancellations (PO-134688 shape)', async () => {
  await connectDB(); await wipe()
  const delivered1 = await job({ status: 'dispatched', packSizeGrams: 500, targetUnits: 200 })
  const delivered2 = await job({ status: 'dispatched', packSizeGrams: 1000, targetUnits: 120 })
  const cancelled1 = await job({ status: 'cancelled', packSizeGrams: 500, targetUnits: 100 })
  const cancelled2 = await job({ status: 'cancelled', packSizeGrams: 1000, targetUnits: 80 })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-134688', clientName: 'Firstclub', clientGstin: 'G1', createdBy: 'seed',
    status: 'expired', dispatchTargetDate: new Date('2026-08-05'),
    lines: [
      { clientSku: 'MP1', qty: 200, packSizeGrams: 500, productLabel: 'Poha', jobId: delivered1._id },
      { clientSku: 'MP2', qty: 120, packSizeGrams: 1000, productLabel: 'Besan', jobId: delivered2._id },
      { clientSku: 'MP3', qty: 100, packSizeGrams: 500, productLabel: 'MP Atta', jobId: cancelled1._id },
      { clientSku: 'MP4', qty: 80, packSizeGrams: 1000, productLabel: 'Kashmiri Chili', jobId: cancelled2._id },
    ],
    createdJobIds: [delivered1._id, delivered2._id, cancelled1._id, cancelled2._id],
  })
  // Deliver the two live lines (slightly short of order), nothing on the cancelled ones.
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-134688'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-08-04'),
    lines: [
      { jobId: delivered1._id, clientSku: 'MP1', dispatchedUnits: 190, unitSellPrice: 50, gstRate: 5 },
      { jobId: delivered2._id, clientSku: 'MP2', dispatchedUnits: 110, unitSellPrice: 50, gstRate: 5 },
    ] })

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const f = facts.find(x => x.poNumbers.includes('PO-134688'))!
  const bySku = Object.fromEntries(f.lines.map(l => [l.sku, l]))
  // Cancelled lines flagged, live lines not.
  expect(f.lines.filter(l => l.cancelled)).toHaveLength(2)
  expect(bySku['MP Atta 500g'].cancelled).toBe(true)
  expect(bySku['Kashmiri Chili 1kg'].cancelled).toBe(true)
  // Live lines delivered slightly short.
  expect(bySku['Poha 500g'].deliveredUnits).toBe(190)
  expect(bySku['Poha 500g'].cancelled).toBe(false)
  expect(f.orderedUnits).toBe(500)
  expect(f.deliveredUnits).toBe(300)   // 190 + 110
})

test('buildDemandFacts: delivered rolls a made-up line across its makeup subtree', async () => {
  await connectDB(); await wipe()
  const root = await job({ status: 'completed', shortId: 'SH-20', packSizeGrams: 1000, targetUnits: 300 })
  const child = await job({ status: 'dispatched', shortId: 'SH-20a', packSizeGrams: 1000, targetUnits: 200, parentJobId: root._id })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-ROLL', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-08-05'),
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, productLabel: 'Ragi', jobId: root._id }],
    createdJobIds: [root._id, child._id],
  })
  await dispatched(root._id, 100)     // 100 on the original job
  await dispatched(child._id, 200)    // 200 on the makeup child

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const f = facts.find(x => x.poNumbers.includes('PO-ROLL'))!
  expect(f.lines[0].deliveredUnits).toBe(300)   // 100 + 200 rolled onto the line
  expect(f.deliveredPct).toBe(100)
  // The dispatched makeup child is listed but not counted as a cancelled line.
  expect(f.makeupChildren).toHaveLength(1)
  expect(f.makeupChildren[0].status).toBe('dispatched')
})

test('buildDemandFacts: packing funnel (coded/packed) rolls the makeup subtree, ahead of dispatch', async () => {
  await connectDB(); await wipe()
  const root = await job({ status: 'in_progress', shortId: 'SH-30', packSizeGrams: 1000, targetUnits: 500 })
  const child = await job({ status: 'in_progress', shortId: 'SH-30a', packSizeGrams: 1000, targetUnits: 100, parentJobId: root._id })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-PACK', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-08-20'),
    lines: [{ clientSku: 'SKU1', qty: 500, packSizeGrams: 1000, productLabel: 'Ragi', jobId: root._id }],
    createdJobIds: [root._id, child._id],
  })
  await tally(root._id, 'packer_code_all_pouches', 400)
  await tally(child._id, 'packer_code_all_pouches', 50)   // rolls onto the line
  await tally(root._id, 'packer_box_and_carton', 300)
  await dispatched(root._id, 120)

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const f = facts.find(x => x.poNumbers.includes('PO-PACK'))!
  expect(f.codedUnits).toBe(450)      // 400 + 50 across the subtree
  expect(f.packedUnits).toBe(300)
  expect(f.deliveredUnits).toBe(120)  // packing runs ahead of dispatch
  expect(f.lines[0].codedUnits).toBe(450)
  expect(f.lines[0].packedUnits).toBe(300)
  // completion = (coded 450 + packed 300 + dispatched 120) / (target 500 × 3 stages) = 870/1500 = 58%
  expect(f.completionPct).toBe(58)
})

test('completionPct: clamps over-count to target and backfills an under-recorded upstream stage', async () => {
  await connectDB(); await wipe()
  const root = await job({ status: 'in_progress', shortId: 'SH-31', packSizeGrams: 1000, targetUnits: 800 })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-CLAMP', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-08-20'),
    lines: [{ clientSku: 'SKU1', qty: 800, packSizeGrams: 1000, productLabel: 'Ragi', jobId: root._id }],
    createdJobIds: [root._id],
  })
  // Data gap: coded under-recorded (300) though packed is 820 (>target, over-packed); 120 shipped.
  await tally(root._id, 'packer_code_all_pouches', 300)
  await tally(root._id, 'packer_box_and_carton', 820)
  await dispatched(root._id, 120)

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const f = facts.find(x => x.poNumbers.includes('PO-CLAMP'))!
  // packed clamps 820→800; coded backfills 300→800 (can't pack what wasn't coded); dispatched 120.
  // (800 + 800 + 120) / (800 × 3) = 1720/2400 = 72% (round(71.6)).
  expect(f.completionPct).toBe(72)
})

test('buildDemandFacts: QC status — held (qc_hold) outranks pending (open gate task)', async () => {
  await connectDB(); await wipe()
  const held = await job({ status: 'qc_hold', packSizeGrams: 1000, targetUnits: 100 })
  const pending = await job({ status: 'in_progress', packSizeGrams: 1000, targetUnits: 100 })
  const clean = await job({ status: 'in_progress', packSizeGrams: 1000, targetUnits: 100 })
  await gateTask(pending._id, 'qm_qc_gate_2', 'ready')      // awaiting sign-off
  await gateTask(clean._id, 'qm_qc_gate_2', 'done')          // already passed → not pending
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-QC', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-08-20'),
    lines: [
      { clientSku: 'A', qty: 100, packSizeGrams: 1000, productLabel: 'Held', jobId: held._id },
      { clientSku: 'B', qty: 100, packSizeGrams: 1000, productLabel: 'Pending', jobId: pending._id },
      { clientSku: 'C', qty: 100, packSizeGrams: 1000, productLabel: 'Clean', jobId: clean._id },
    ],
    createdJobIds: [held._id, pending._id, clean._id],
  })

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const f = facts.find(x => x.poNumbers.includes('PO-QC'))!
  const bySku = Object.fromEntries(f.lines.map(l => [l.sku, l]))
  expect(bySku['Held 1kg'].qcStatus).toBe('held')
  expect(bySku['Pending 1kg'].qcStatus).toBe('pending')
  expect(bySku['Clean 1kg'].qcStatus).toBe(null)
  expect(f.qcHeldLines).toBe(1)
  expect(f.qcPendingLines).toBe(1)
})

test('buildDemandFacts: GRN fill rate = accepted ÷ ordered, summed across the run\'s member PO(s); null with no GRN yet', async () => {
  await connectDB(); await wipe()
  const job1 = await job({ status: 'dispatched', packSizeGrams: 1000, targetUnits: 100 })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-GRN', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-08-05'),
    lines: [{ clientSku: 'SKU1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi', jobId: job1._id }],
    createdJobIds: [job1._id],
  })
  await dispatched(job1._id, 100)
  // No GRN yet — null, not 0%.
  const before = (await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })).facts.find(f => f.poNumbers.includes('PO-GRN'))!
  expect(before.grnFillRate).toBeNull()
  expect(before.grnAcceptedUnits).toBe(0)

  // GRN comes in: 85 accepted, 10 damaged, 5 rejected (100 physically received, of which 85 good).
  await GrnReceipt.create({
    orgId: ORG, poNumber: 'PO-GRN', clientGstin: 'G1', clientName: 'Acme', status: 'discrepancy',
    grns: [{ uploadedAt: NOW, uploadedBy: 'seed', fileHash: 'h1',
      parsedLines: [{ clientSku: 'SKU1', receivedQty: 85, damagedQty: 10, rejectedQty: 5 }] }],
  })
  const after = (await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })).facts.find(f => f.poNumbers.includes('PO-GRN'))!
  expect(after.grnAcceptedUnits).toBe(85)
  expect(after.grnDamagedUnits).toBe(10)
  expect(after.grnRejectedUnits).toBe(5)
  expect(after.grnFillRate).toBe(85)   // 85/100
})

test('buildDemandFacts: a duplicate/orphan draft sharing a real PO number does not inherit its GRN credit', async () => {
  await connectDB(); await wipe()
  // The real run: PO-DUP actually produced + dispatched + completed.
  const realJob = await job({ status: 'completed', packSizeGrams: 1000, targetUnits: 100 })
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-DUP', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'completed',
    dispatchTargetDate: new Date('2026-07-10'),
    lines: [{ clientSku: 'SKU1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi', jobId: realJob._id }],
    createdJobIds: [realJob._id],
  })
  await dispatched(realJob._id, 100)
  await GrnReceipt.create({
    orgId: ORG, poNumber: 'PO-DUP', clientGstin: 'G1', clientName: 'Acme', status: 'reconciled',
    grns: [{ uploadedAt: NOW, uploadedBy: 'seed', fileHash: 'h2',
      parsedLines: [{ clientSku: 'SKU1', receivedQty: 100, damagedQty: 0, rejectedQty: 0 }] }],
  })
  // An orphan re-upload of the SAME PO number: never produced, no dispatch date, still sitting in review.
  await PoDraft.create({
    orgId: ORG, poNumber: 'PO-DUP', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'review',
    lines: [{ clientSku: 'SKU1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi' }],
  })

  const { facts } = await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })
  const real = facts.find(f => f.status === 'completed' && f.poNumbers.includes('PO-DUP'))!
  const orphan = facts.find(f => f.status === 'review' && f.poNumbers.includes('PO-DUP'))!
  expect(real.grnFillRate).toBe(100)
  expect(real.deliveredUnits).toBe(100)
  // The orphan never shipped anything and must NOT borrow the real run's GRN acknowledgement.
  expect(orphan.deliveredUnits).toBe(0)
  expect(orphan.grnFillRate).toBeNull()
  expect(orphan.grnAcceptedUnits).toBe(0)
})

test('buildDemandFacts: closed orders honour the dispatch-target window; open orders always show', async () => {
  await connectDB(); await wipe()
  // Two closed orders — one targeted inside a recent window, one 100 days before NOW — plus a live open
  // one whose target is old (to prove open ignores the window).
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-OLD', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed',
    status: 'expired', dispatchTargetDate: new Date(NOW.getTime() - 100 * 864e5), lines: [], createdJobIds: [] })
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-RECENT', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed',
    status: 'completed', dispatchTargetDate: new Date(NOW.getTime() - 3 * 864e5), lines: [], createdJobIds: [] })
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-LIVE', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed',
    status: 'created', dispatchTargetDate: new Date(NOW.getTime() - 100 * 864e5), lines: [], createdJobIds: [] })

  // A [NOW-7d, NOW+1d) window keeps the recent closed order + the open one, drops the 100-day-old closed.
  const from = new Date(NOW.getTime() - 7 * 864e5)
  const to = new Date(NOW.getTime() + 864e5)
  const windowed = (await buildDemandFacts(ORG, NOW, { closedFrom: from, closedTo: to })).facts.map(f => f.poNumbers[0])
  expect(windowed).toContain('PO-LIVE')
  expect(windowed).toContain('PO-RECENT')
  expect(windowed).not.toContain('PO-OLD')
  // No bound → all three present.
  const all = (await buildDemandFacts(ORG, NOW, { closedFrom: null, closedTo: null })).facts.map(f => f.poNumbers[0])
  expect(all).toEqual(expect.arrayContaining(['PO-OLD', 'PO-RECENT', 'PO-LIVE']))
})

test('factSignature: stable to labels, sensitive to delivered / status / due-date changes', async () => {
  const base = {
    id: 'x', soCode: 'AXH05', poNumbers: ['P1'], clientName: 'Acme', status: 'created', closeReason: null,
    closed: false, dueStatus: 'future', dispatchTargetDate: '2026-08-05',
    orderedUnits: 100, orderedKg: 100, codedUnits: 60, packedUnits: 55, deliveredUnits: 50, deliveredKg: 50,
    deliveredPct: 50, completionPct: 55, qcHeldLines: 0, qcPendingLines: 0,
    grnAcceptedUnits: 0, grnDamagedUnits: 0, grnRejectedUnits: 0, grnFillRate: null,
    lines: [{ sku: 'A 1kg', orderedUnits: 100, orderedKg: 100, codedUnits: 60, packedUnits: 55, deliveredUnits: 50, deliveredKg: 50, fillPct: 50, jobStatus: 'in_progress', cancelled: false, qcStatus: null }],
    makeupChildren: [],
  } as any
  const sig = factSignature(base)
  // Cosmetic-only changes (client name, SO code) do not move the signature.
  expect(factSignature({ ...base, clientName: 'Renamed', soCode: 'ZZH01' })).toBe(sig)
  // Real changes do: more delivered, packing progressing, QC state, a GRN coming in, or crossing the due date.
  expect(factSignature({ ...base, deliveredUnits: 80 })).not.toBe(sig)
  expect(factSignature({ ...base, packedUnits: 90 })).not.toBe(sig)
  expect(factSignature({ ...base, completionPct: 70 })).not.toBe(sig)
  expect(factSignature({ ...base, qcHeldLines: 1 })).not.toBe(sig)
  expect(factSignature({ ...base, dueStatus: 'past' })).not.toBe(sig)
  expect(factSignature({ ...base, grnAcceptedUnits: 85, grnFillRate: 85 })).not.toBe(sig)
})

test('resolveRange: presets map to IST dispatch-target windows; custom is inclusive; bad input falls back', () => {
  const sot = startOfTodayIST(NOW)   // 00:00 IST of NOW's IST day

  const today = resolveRange('today', null, null, NOW)
  expect(today.range).toBe('today')
  expect(today.from.getTime()).toBe(sot.getTime())
  expect(today.to.getTime()).toBe(sot.getTime() + DAY)

  const yest = resolveRange('yesterday', null, null, NOW)
  expect(yest.from.getTime()).toBe(sot.getTime() - DAY)
  expect(yest.to.getTime()).toBe(sot.getTime())

  const last7 = resolveRange('last7', null, null, NOW)
  expect(last7.from.getTime()).toBe(sot.getTime() - 6 * DAY)  // 7 inclusive IST days ending today
  expect(last7.to.getTime()).toBe(sot.getTime() + DAY)

  const mtd = resolveRange('mtd', null, null, NOW)
  expect(mtd.from.getTime()).toBe(startOfMonthIST(NOW).getTime())
  expect(mtd.to.getTime()).toBe(sot.getTime() + DAY)

  // custom is inclusive of both endpoints: Aug 1..Aug 5 = 5 IST days.
  const custom = resolveRange('custom', '2026-08-01', '2026-08-05', NOW)
  expect(custom.range).toBe('custom')
  expect(custom.to.getTime() - custom.from.getTime()).toBe(5 * DAY)

  // malformed custom / unknown preset → default (last7)
  expect(resolveRange('custom', 'garbage', null, NOW).range).toBe('last7')
  expect(resolveRange('whatever', null, null, NOW).range).toBe('last7')
})
