import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import ProductionJob from '../models/ProductionJob'
import GrnReceipt from '../models/GrnReceipt'
import { challanDispatchedValue } from './grnReconcile'

export interface MlotInput { orderedValue: number; dispatchedValue: number; receivedValue: number | null }
export interface Mlot { dispatchGap: number; reconGap: number | null; mlotTotal: number }

// Shortfall-only: each gap clamps at 0 so GRN excess / over-dispatch never shows as negative MLOT.
export function computeMlot({ orderedValue, dispatchedValue, receivedValue }: MlotInput): Mlot {
  const dispatchGap = Math.max(0, round2(orderedValue - dispatchedValue))
  const reconGap = receivedValue == null ? null : Math.max(0, round2(dispatchedValue - receivedValue))
  return { dispatchGap, reconGap, mlotTotal: round2(dispatchGap + (reconGap ?? 0)) }
}

function round2(n: number): number { return Math.round(n * 100) / 100 }

const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy'] as const

export interface MemberPo { poNumber: string; clientGstin: string; orderedUnits: number; orderedValue: number }

// Ordered units/value per individual member PO, GST-inclusive, from the run draft's sourcePos.
// Legacy single-PO drafts (no sourcePos) fall back to the draft's own lines.
export function memberPosFromDraft(draft: any): MemberPo[] {
  const gstin = draft.get('clientGstin') as string
  const sourcePos = (draft.get('sourcePos') as any[] | undefined)
  const rows = sourcePos?.length
    ? sourcePos.map(sp => ({ poNumber: sp.poNumber as string, clientGstin: (sp.clientGstin as string) ?? gstin, lines: sp.lines as any[] }))
    : [{ poNumber: draft.get('poNumber') as string, clientGstin: gstin, lines: (draft.get('lines') as any[]) ?? [] }]
  return rows.map(r => {
    let orderedUnits = 0, orderedValue = 0
    for (const l of r.lines ?? []) {
      const qty = Number(l.qty) || 0, price = Number(l.unitPrice) || 0, gst = Number(l.gstRate) || 0
      orderedUnits += qty
      orderedValue += qty * price * (1 + gst / 100)
    }
    return { poNumber: r.poNumber, clientGstin: r.clientGstin, orderedUnits, orderedValue: round2(orderedValue) }
  })
}

// Dispatched units/value + received value attributed to ONE component PO, GST-inclusive. Every challan is
// single-PO tagged (the rebuild's split model: one challan per PO, quantity entered by the user), so a PO is
// credited with exactly the line units on challans whose `poNumbers` is that one PO — no inference, no ratio.
// Legacy debris (untagged `poNumbers: []` or multi-PO challans from the old flow) is NOT attributed here and
// is removed in Phase C; a multi-PO challan must never credit its full units to each named PO.
export async function dispatchedForPo(orgId: string, poNumber: string, clientGstin: string): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]
}> {
  const gr = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('reconciliation grns').lean() as any
  const receivedValue = gr && (gr.grns as any[])?.length ? round2(Number(gr.reconciliation?.totalReceivedValue) || 0) : null
  const jobs = await ProductionJob.find({
    orgId, $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
  }).select('_id').lean()
  if (!jobs.length) return { units: 0, value: 0, receivedValue, challanIds: [] }
  const jobIdSet = new Set(jobs.map(j => String(j._id)))
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, poNumbers: poNumber, 'lines.jobId': { $in: jobs.map(j => j._id) } }).lean()
  let units = 0, value = 0
  const challanIds = new Set<string>()
  for (const c of challans) {
    // Only single-PO challans for THIS PO. Skip legacy untagged/multi-PO challans (Phase C debris) so a
    // combined challan can never double-count its units across POs.
    if (((c as any).poNumbers as string[] | undefined)?.length !== 1) continue
    ;(c.lines as any[]).forEach((l) => {
      if (!jobIdSet.has(String(l.jobId))) return
      const u = Number(l.dispatchedUnits) || 0
      if (u <= 0) return
      units += u
      value += challanDispatchedValue([{ clientSku: '', dispatchedUnits: u, unitSellPrice: Number(l.unitSellPrice) || 0, gstRate: Number(l.gstRate) || 0 }], 'inter')
      challanIds.add(String(c._id))
    })
  }
  return { units: round2(units), value: round2(value), receivedValue, challanIds: [...challanIds] }
}

// Write/upsert one immutable snapshot per member PO of a closed run. Idempotent on (orgId, poNumber, clientGstin).
export async function writeCloseoutsForRun(
  orgId: string, draftId: string, closeReason: 'all_dispatched' | 'expired', now: Date = new Date(),
): Promise<void> {
  const draft = await PoDraft.findOne({ _id: draftId, orgId })
  if (!draft) return
  const members = memberPosFromDraft(draft)
  for (const m of members) {
    const d = await dispatchedForPo(orgId, m.poNumber, m.clientGstin)
    const mlot = computeMlot({ orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue })
    await PoCloseout.updateOne(
      { orgId, poNumber: m.poNumber, clientGstin: m.clientGstin },
      { $set: {
        clientName: draft.get('clientName'), closeReason, closedAt: now,
        runPoLabel: draft.get('poNumber'), sourceRunDraftId: draft._id,
        orderedUnits: m.orderedUnits, orderedValue: m.orderedValue,
        dispatchedUnits: d.units, dispatchedValue: d.value, receivedValue: d.receivedValue,
        dispatchGap: mlot.dispatchGap, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal,
        challanIds: d.challanIds,
      } },
      { upsert: true },
    )
  }
}

// After a GRN reconciles a PO whose snapshot already exists, refresh that snapshot's reconGap/MLOT.
// dispatchGap + orderedValue stay frozen; only the received/recon side fills in. No-op if no snapshot.
export async function refreshCloseoutReconForPo(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const snap = await PoCloseout.findOne({ orgId, poNumber, clientGstin })
  if (!snap) return
  const d = await dispatchedForPo(orgId, poNumber, clientGstin)
  const mlot = computeMlot({ orderedValue: snap.get('orderedValue'), dispatchedValue: snap.get('dispatchedValue'), receivedValue: d.receivedValue })
  snap.set({ receivedValue: d.receivedValue, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal })
  await snap.save()
}

// Back-compat: resolve a challan to its PO then delegate. Kept for any caller still passing a challanId.
export async function refreshCloseoutReconForChallan(orgId: string, challanId: string): Promise<void> {
  const ch = await Challan.findOne({ _id: challanId, orgId }).select('poNumbers clientGstin').lean()
  if (!ch) return
  const poNumber = ((ch.poNumbers as string[]) ?? [])[0]
  if (!poNumber) return
  await refreshCloseoutReconForPo(orgId, poNumber, ch.clientGstin as string)
}
