// backend/src/services/rawInwarding.ts
import RawMaterial from '../models/RawMaterial'
import GrainLot from '../models/GrainLot'
import RawMaterialLedger from '../models/RawMaterialLedger'
import MaterialPO from '../models/MaterialPO'
import { assignLotId } from './shortId'
import { applyReceipt } from './materials'
import { lotStatusFromQc, computeRemainingByLot } from './rawStock'
import { MAX_INSPECTION_PHOTOS, MAX_LAB_REPORTS, type InspectionPhoto, type LabReport } from './photos'

export interface InwardingInput {
  orgId: string; createdBy: string; rawMaterialId: string; qtyReceived: number
  vendorId?: string; supplierBatchRef?: string; unitCost?: number
  qc?: { moisture?: number; foreignMatter?: number; result?: 'pass' | 'hold'; photoPath?: string }
  poId?: string; lineIndex?: number
}
export interface InwardingResult { _id: string; lotId: string; status: 'open' | 'quarantined' }

const RECEIVABLE = ['approved', 'sent', 'partially_received']

// Record a delivery: create a lot + (for an open lot) a receipt ledger row, optionally advancing
// a linked raw PO line. A QC hold parks the lot quarantined with no ledger row until released.
export async function recordInwarding(input: InwardingInput): Promise<InwardingResult> {
  const qty = Math.max(0, Number(input.qtyReceived) || 0)
  if (qty <= 0) throw new Error('invalid_value')
  const material = await RawMaterial.findOne({ _id: input.rawMaterialId, orgId: input.orgId }).lean()
  if (!material) throw new Error('raw_material_not_found')

  const result: 'pass' | 'hold' = input.qc?.result === 'hold' ? 'hold' : 'pass'
  const status = lotStatusFromQc(result)
  const lotId = await assignLotId(input.orgId, (material as any).varietyKey)

  // PO-linked: validate receivability BEFORE any writes to avoid orphan lots/ledger rows.
  // Raw and intermediate POs both draw material from RawMaterial, so both inward through here.
  let po: Awaited<ReturnType<typeof MaterialPO.findOne>> | null = null
  if (input.poId != null && input.lineIndex != null) {
    po = await MaterialPO.findOne({ _id: input.poId, orgId: input.orgId, kind: { $in: ['raw', 'intermediate'] } })
    if (!po || !RECEIVABLE.includes(po.get('status'))) throw new Error('po_not_receivable')
  }

  const lot = await GrainLot.create({
    orgId: input.orgId, rawMaterialId: input.rawMaterialId, lotId,
    supplierBatchRef: input.supplierBatchRef || undefined,
    vendorId: input.vendorId || undefined,
    qtyReceived: qty, status, unitCost: input.unitCost,
    qc: { moisture: input.qc?.moisture, foreignMatter: input.qc?.foreignMatter,
      result, photoPath: input.qc?.photoPath || undefined },
    poId: input.poId || undefined, receivedAt: new Date(), receivedBy: input.createdBy,
  })

  // Ledger row only for available (open) stock; quarantined writes nothing until released.
  if (status === 'open') {
    await RawMaterialLedger.create({
      orgId: input.orgId, rawMaterialId: input.rawMaterialId, lotId, delta: qty,
      reason: 'receipt', poId: input.poId || undefined, createdBy: input.createdBy,
    })
  }

  // PO-linked: advance the line (physical receipt regardless of QC) + recompute PO status.
  // `po` is already loaded and validated above — no second DB hit.
  if (po) {
    const lines = (po.get('lines') as any[]).map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived }))
    const applied = applyReceipt(lines, { [Number(input.lineIndex)]: qty })
    ;(po.get('lines') as any[]).forEach((l, i) => { l.qtyReceived = applied.lines[i].qtyReceived })
    po.set('status', applied.status)
    await po.save()
  }

  return { _id: String(lot._id), lotId, status }
}

// Close an open lot: write off any remainder, then mark closed. Remaining is derived from the ledger.
export async function closeLot(opts: { orgId: string; lotDocId: string; closedReason?: string; closedBy: string }): Promise<void> {
  const lot = await GrainLot.findOne({ _id: opts.lotDocId, orgId: opts.orgId })
  if (!lot) throw new Error('lot_not_found')
  if (lot.get('status') !== 'open') throw new Error('lot_not_open')
  const lotId = lot.get('lotId') as string
  const deltas = await RawMaterialLedger.find({ orgId: opts.orgId, lotId }).select('lotId delta').lean()
  const remaining = computeRemainingByLot(deltas.map(d => ({ lotId: d.lotId, delta: d.delta })))[lotId] ?? 0
  if (remaining > 0) {
    await RawMaterialLedger.create({
      orgId: opts.orgId, rawMaterialId: lot.get('rawMaterialId'), lotId, delta: -remaining,
      reason: 'write_off', note: opts.closedReason, createdBy: opts.closedBy,
    })
  }
  lot.set('status', 'closed')
  lot.set('closedReason', opts.closedReason)
  lot.set('closedBy', opts.closedBy)
  await lot.save()
}

// Resolve a quarantined lot via the HACCP incoming-goods inspection: release (record the QC reading,
// write the held receipt → open/available) or reject (record the reading + reason, close, no ledger).
// The moisture/foreign-matter reading and inspector are stamped on the lot either way for the audit trail.
export async function disposeQuarantine(opts: {
  orgId: string; lotDocId: string; decision: 'release' | 'reject'; by: string; byName?: string
  qc?: { moisture?: number; foreignMatter?: number; notes?: string; photos?: InspectionPhoto[] }
  labReports?: LabReport[]
}): Promise<void> {
  const lot = await GrainLot.findOne({ _id: opts.lotDocId, orgId: opts.orgId })
  if (!lot) throw new Error('lot_not_found')
  if (lot.get('status') !== 'quarantined') throw new Error('lot_not_quarantined')

  // Stamp the recorded inspection reading + who/when (HACCP evidence), regardless of outcome. Build a
  // fresh plain object (mutating the existing subdocument in place doesn't mark it modified).
  const prev = (lot.get('qc') as Record<string, unknown>) ?? {}
  const qc: Record<string, unknown> = {
    moisture: opts.qc?.moisture != null && Number.isFinite(opts.qc.moisture) ? opts.qc.moisture : prev.moisture,
    foreignMatter: opts.qc?.foreignMatter != null && Number.isFinite(opts.qc.foreignMatter) ? opts.qc.foreignMatter : prev.foreignMatter,
    notes: opts.qc?.notes ? String(opts.qc.notes).slice(0, 500) : prev.notes,
    // Inspection photos are additive evidence — a re-inspection adds to the trail rather than
    // silently replacing what a previous inspector saw. Capped, oldest kept.
    photos: opts.qc?.photos?.length
      ? [...((prev.photos as InspectionPhoto[] | undefined) ?? []), ...opts.qc.photos].slice(0, MAX_INSPECTION_PHOTOS)
      : prev.photos,
    photoPath: prev.photoPath,
    result: opts.decision === 'release' ? 'pass' : 'hold',
  }
  lot.set('qc', qc)
  lot.markModified('qc')

  // Lab reports are additive evidence, like inspection photos — a re-inspection appends rather than
  // replacing what a prior inspector attached. Capped, oldest kept.
  if (opts.labReports?.length) {
    const prev = (lot.get('labReports') as LabReport[] | undefined) ?? []
    lot.set('labReports', [...prev, ...opts.labReports].slice(0, MAX_LAB_REPORTS))
  }

  lot.set('inspectedBy', opts.by)
  if (opts.byName) lot.set('inspectedByName', opts.byName)
  lot.set('inspectedAt', new Date())

  if (opts.decision === 'release') {
    await RawMaterialLedger.create({
      orgId: opts.orgId, rawMaterialId: lot.get('rawMaterialId'), lotId: lot.get('lotId'),
      delta: lot.get('qtyReceived'), reason: 'receipt', poId: lot.get('poId') || undefined, createdBy: opts.by,
    })
    lot.set('status', 'open')
  } else {
    lot.set('status', 'closed')
    lot.set('closedReason', 'qc_reject')
    lot.set('closedBy', opts.by)
  }
  await lot.save()
}
