// backend/src/test-raw-lot-lifecycle.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { recordInwarding, closeLot, disposeQuarantine } from './services/rawInwarding'
import { computeRemainingByLot } from './services/rawStock'
import QualitySpec from './models/QualitySpec'

async function makeMaterial() {
  return RawMaterial.create({ orgId: 'qa', name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })
}
// A reviewed, active acceptance limit so the conformance gate has something to judge against.
async function makeSpec(subjectRef: string, parameter: string, min: number | null, max: number | null) {
  return QualitySpec.create({ orgId: 'qa', stage: 'grain_inspection', subjectType: 'raw_material',
    subjectRef, parameter, min, max, active: true, needsReview: false })
}
async function remaining(lotId: string) {
  const d = await RawMaterialLedger.find({ orgId: 'qa', lotId }).select('lotId delta').lean()
  return computeRemainingByLot(d.map(x => ({ lotId: x.lotId, delta: x.delta })))[lotId] ?? 0
}

test('closeLot writes write_off remainder + closes; only open lots', async () => {
  await connectDB()
  const m = await makeMaterial()
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 500, qc: { result: 'pass' } })
  await closeLot({ orgId: 'qa', lotDocId: r._id, closedReason: 'spoiled', closedBy: 'qa' })
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.status, 'closed')
  assert.equal(lot!.closedReason, 'spoiled')
  assert.equal(await remaining(r.lotId), 0)   // write_off -500 cancels receipt +500
  // closing again fails (not open)
  await assert.rejects(closeLot({ orgId: 'qa', lotDocId: r._id, closedBy: 'qa' }), /lot_not_open/)
})

test('disposeQuarantine release → open + receipt; reject → closed, no ledger', async () => {
  await connectDB()
  const m = await makeMaterial()
  const held = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 300, qc: { result: 'hold' } })
  assert.equal(held.status, 'quarantined')
  assert.equal(await remaining(held.lotId), 0)
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa' })
  let lot = await GrainLot.findById(held._id).lean()
  assert.equal(lot!.status, 'open')
  assert.equal(await remaining(held.lotId), 300)   // receipt written on release

  const held2 = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 200, qc: { result: 'hold' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held2._id, decision: 'reject', by: 'qa' })
  lot = await GrainLot.findById(held2._id).lean()
  assert.equal(lot!.status, 'closed')
  assert.equal(lot!.closedReason, 'qc_reject')
  assert.equal(await remaining(held2.lotId), 0)    // never entered available stock
})

test('disposeQuarantine attaches lab-report PDFs to the lot (additive across re-inspection)', async () => {
  await connectDB()
  const m = await makeMaterial()
  const fb = (n: string) => `https://firebasestorage.googleapis.com/v0/b/mflow/o/${n}.pdf`
  const held = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 100, qc: { result: 'hold' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa',
    labReports: [{ url: fb('lab-a'), name: 'FSSAI report' }] })
  let lot = await GrainLot.findById(held._id).lean() as any
  assert.equal(lot.labReports.length, 1)
  assert.equal(lot.labReports[0].name, 'FSSAI report')
  // Re-quarantine and dispose again: the second report APPENDS rather than replacing the first.
  await GrainLot.updateOne({ _id: held._id }, { $set: { status: 'quarantined' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa', labReports: [{ url: fb('lab-b') }] })
  lot = await GrainLot.findById(held._id).lean() as any
  assert.equal(lot.labReports.length, 2)
})

test('inward inspection persists the full reading set + visual/odour/fumigation on release', async () => {
  await connectDB()
  const m = await makeMaterial()
  const held = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 400, qc: { result: 'hold' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa', byName: 'Vedika',
    qc: {
      moisture: 11.5,
      readings: { moisture: 11.5, broken: 2, damaged: 1, deadInsects: 3, discoloured: 4, gluten: 10.2 },
      visual: { colour: false, appearance: false, webbing: true, sizeUniformity: true },
      odour: 'normal',
      fumigationDate: new Date('2026-07-01'),
      coa: { url: 'https://firebasestorage.googleapis.com/v0/b/mflow/o/coa-a.pdf', name: 'COA A12' },
    } })
  const lot = await GrainLot.findById(held._id).lean() as any
  assert.equal(lot.status, 'open')
  assert.equal(lot.qc.moisture, 11.5)             // still mirrored for legacy readers
  assert.equal(lot.qc.readings.broken, 2)
  assert.equal(lot.qc.readings.discoloured, 4)    // mouldy/discoloured is a count now
  assert.equal(lot.qc.readings.gluten, 10.2)
  assert.equal(lot.qc.visual.webbing, true)
  assert.equal(lot.qc.visual.sizeUniformity, true)   // grain size uniformity is a yes/no visual now
  assert.equal(lot.qc.odour, 'normal')
  assert.ok(lot.qc.fumigationDate)
  assert.equal(lot.qc.coa.name, 'COA A12')
  assert.equal(lot.inspectedByName, 'Vedika')
})

test('conformance gate: release with a reading out of spec needs a written override; reject does not', async () => {
  await connectDB()
  const m = await makeMaterial()
  await makeSpec(String(m._id), 'moisture', null, 13)   // moisture max 13%
  // Release with moisture 15 (out of spec) and no override → rejected.
  const held = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 100, qc: { result: 'hold' } })
  await assert.rejects(
    disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa',
      qc: { moisture: 15, readings: { moisture: 15 } } }),
    /override_note_required/)
  let lot = await GrainLot.findById(held._id).lean() as any
  assert.equal(lot.status, 'quarantined')            // still held — nothing was written

  // Same reading WITH an override note → released, note + outOfSpec recorded.
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa',
    qc: { moisture: 15, readings: { moisture: 15 }, outOfSpec: ['moisture'], overrideNote: 'Kiln-drying before milling.' } })
  lot = await GrainLot.findById(held._id).lean() as any
  assert.equal(lot.status, 'open')
  assert.deepEqual(lot.qc.outOfSpec, ['moisture'])
  assert.equal(lot.qc.overrideNote, 'Kiln-drying before milling.')

  // A REJECT of an out-of-spec lot never needs an override (rejecting is the expected outcome).
  const held2 = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 100, qc: { result: 'hold' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held2._id, decision: 'reject', by: 'qa',
    qc: { moisture: 15, readings: { moisture: 15 } } })
  lot = await GrainLot.findById(held2._id).lean() as any
  assert.equal(lot.status, 'closed')
})

test('conformance gate: an in-spec release passes with no override', async () => {
  await connectDB()
  const m = await makeMaterial()
  await makeSpec(String(m._id), 'moisture', null, 13)
  const held = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 100, qc: { result: 'hold' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa',
    qc: { moisture: 12, readings: { moisture: 12 } } })
  const lot = await GrainLot.findById(held._id).lean() as any
  assert.equal(lot.status, 'open')
})

test('parseLabReports rejects non-storage URLs and caps count', async () => {
  const { parseLabReports, MAX_LAB_REPORTS } = await import('./services/photos')
  assert.equal(parseLabReports([{ url: 'https://evil.example.com/x.pdf' }]).length, 0)
  assert.equal(parseLabReports('not a url').length, 0)
  const many = Array.from({ length: MAX_LAB_REPORTS + 3 }, (_, i) => ({ url: `https://firebasestorage.googleapis.com/o/r${i}.pdf` }))
  assert.equal(parseLabReports(many).length, MAX_LAB_REPORTS)
})
