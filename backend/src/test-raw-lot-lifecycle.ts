// backend/src/test-raw-lot-lifecycle.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { recordInwarding, closeLot, disposeQuarantine } from './services/rawInwarding'
import { computeRemainingByLot } from './services/rawStock'

async function makeMaterial() {
  return RawMaterial.create({ orgId: 'qa', name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })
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

test('parseLabReports rejects non-storage URLs and caps count', async () => {
  const { parseLabReports, MAX_LAB_REPORTS } = await import('./services/photos')
  assert.equal(parseLabReports([{ url: 'https://evil.example.com/x.pdf' }]).length, 0)
  assert.equal(parseLabReports('not a url').length, 0)
  const many = Array.from({ length: MAX_LAB_REPORTS + 3 }, (_, i) => ({ url: `https://firebasestorage.googleapis.com/o/r${i}.pdf` }))
  assert.equal(parseLabReports(many).length, MAX_LAB_REPORTS)
})
