// backend/src/test-raw-inwarding.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import MaterialPO from './models/MaterialPO'
import { recordInwarding } from './services/rawInwarding'
import { computeOnHandByMaterial } from './services/rawStock'

async function makeMaterial() {
  return RawMaterial.create({ orgId: 'qa', name: 'Wheat Sharbati', varietyKey: 'wheat', createdBy: 'qa' })
}

test('standalone inwarding (QC pass) → open lot + receipt row + on-hand', async () => {
  await connectDB()
  const m = await makeMaterial()
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 500, supplierBatchRef: 'SB-1', qc: { moisture: 11, result: 'pass' } })
  assert.equal(r.status, 'open')
  assert.match(r.lotId, /^GRN-WH-\d{3}$/)
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.status, 'open')
  assert.equal(lot!.qtyReceived, 500)
  const rows = await RawMaterialLedger.find({ orgId: 'qa', lotId: r.lotId }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, 500)
  assert.equal(rows[0].reason, 'receipt')
  const oh = computeOnHandByMaterial(
    (await RawMaterialLedger.find({ orgId: 'qa' }).select('rawMaterialId delta').lean())
      .map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta })))
  assert.equal(oh[String(m._id)], 500)
})

test('QC hold → quarantined lot, NO ledger row (not in on-hand)', async () => {
  await connectDB()
  const m = await makeMaterial()
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 400, qc: { result: 'hold' } })
  assert.equal(r.status, 'quarantined')
  const rows = await RawMaterialLedger.find({ orgId: 'qa', lotId: r.lotId }).lean()
  assert.equal(rows.length, 0)
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.qtyReceived, 400)   // physical qty recorded on the doc
})

test('PO-linked inwarding advances the PO line + status', async () => {
  await connectDB()
  const m = await makeMaterial()
  const po = await MaterialPO.create({ orgId: 'qa', vendorId: new mongoose.Types.ObjectId(),
    kind: 'raw', poNumber: 'RM-T', createdBy: 'qa', status: 'approved',
    lines: [{ materialId: m._id, qtyOrdered: 1000 }] })
  // partial
  await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 600, qc: { result: 'pass' }, poId: String(po._id), lineIndex: 0 })
  let fresh = await MaterialPO.findById(po._id).lean()
  assert.equal(fresh!.lines[0].qtyReceived, 600)
  assert.equal(fresh!.status, 'partially_received')
  // remainder → received
  await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 400, qc: { result: 'pass' }, poId: String(po._id), lineIndex: 0 })
  fresh = await MaterialPO.findById(po._id).lean()
  assert.equal(fresh!.lines[0].qtyReceived, 1000)
  assert.equal(fresh!.status, 'received')
})

test('invalid qty and unknown material throw', async () => {
  await connectDB()
  const m = await makeMaterial()
  await assert.rejects(recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 0 }),
    /invalid_value/)
  await assert.rejects(recordInwarding({ orgId: 'qa', createdBy: 'qa',
    rawMaterialId: String(new mongoose.Types.ObjectId()), qtyReceived: 100 }), /raw_material_not_found/)
})

test('PO-linked inwarding to a non-receivable PO throws and creates NO lot/ledger', async () => {
  await connectDB()
  const m = await makeMaterial()
  const po = await MaterialPO.create({ orgId: 'qa', vendorId: new mongoose.Types.ObjectId(),
    kind: 'raw', poNumber: 'RM-CLOSED', createdBy: 'qa', status: 'closed',
    lines: [{ materialId: m._id, qtyOrdered: 500 }] })
  await assert.rejects(
    recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
      qtyReceived: 200, qc: { result: 'pass' }, poId: String(po._id), lineIndex: 0 }),
    /po_not_receivable/
  )
  const lots = await GrainLot.find({ orgId: 'qa' }).lean()
  assert.equal(lots.length, 0, 'expected no orphan lot after po_not_receivable throw')
  const ledgerRows = await RawMaterialLedger.find({ orgId: 'qa' }).lean()
  assert.equal(ledgerRows.length, 0, 'expected no orphan ledger row after po_not_receivable throw')
})
