import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import ProductionJob from '../models/ProductionJob'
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

// Dispatched units/value + received value for one PO, summed over its dispatched challans.
export async function dispatchedForPo(orgId: string, poNumber: string, clientGstin: string): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]
}> {
  // Match this PO's dispatched challans two ways: by challan.poNumbers (split challans) AND by the
  // challanId stamped on the PO's dispatched jobs (legacy challans whose poNumbers[] was never populated).
  const jobs = await ProductionJob.find({
    orgId, challanId: { $ne: null },
    $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
  }).select('challanId').lean()
  const jobChallanIds = [...new Set(jobs.map(j => String(j.challanId)).filter(v => v && v !== 'undefined'))]
  const match: Record<string, unknown>[] = [{ poNumbers: poNumber }]
  if (jobChallanIds.length) match.push({ _id: { $in: jobChallanIds } })
  const challans = await Challan.find({ orgId, clientGstin, status: { $in: DISPATCHED_STATUSES }, $or: match }).lean()
  let units = 0, value = 0, received = 0, anyGrn = false
  const challanIds: string[] = []
  const seen = new Set<string>()
  for (const c of challans) {
    const cid = String(c._id)
    if (seen.has(cid)) continue
    seen.add(cid)
    challanIds.push(cid)
    const lines = (c.lines as any[]).map(l => ({ clientSku: l.clientSku, batchCode: l.batchCode, dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice ?? 0, gstRate: l.gstRate ?? 0 }))
    units += lines.reduce((s, l) => s + (Number(l.dispatchedUnits) || 0), 0)
    value += challanDispatchedValue(lines, (c.gstMode as 'intra' | 'inter') ?? 'inter')
    const recon = (c as any).grnReconciliation
    if (recon && typeof recon.totalReceivedValue === 'number') { received += recon.totalReceivedValue; anyGrn = true }
  }
  return { units, value: round2(value), receivedValue: anyGrn ? round2(received) : null, challanIds }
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

// After a GRN reconciles a challan whose PO already closed, refresh that snapshot's reconGap/MLOT.
// dispatchGap + orderedValue stay frozen; only the received/recon side fills in. No-op if no snapshot.
export async function refreshCloseoutReconForChallan(orgId: string, challanId: string): Promise<void> {
  const ch = await Challan.findOne({ _id: challanId, orgId }).select('poNumbers clientGstin').lean()
  if (!ch) return
  const poNumber = ((ch.poNumbers as string[]) ?? [])[0]
  if (!poNumber) return
  const snap = await PoCloseout.findOne({ orgId, poNumber, clientGstin: ch.clientGstin as string })
  if (!snap) return
  const d = await dispatchedForPo(orgId, poNumber, ch.clientGstin as string)
  const mlot = computeMlot({ orderedValue: snap.get('orderedValue'), dispatchedValue: snap.get('dispatchedValue'), receivedValue: d.receivedValue })
  snap.set({ receivedValue: d.receivedValue, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal })
  await snap.save()
}
