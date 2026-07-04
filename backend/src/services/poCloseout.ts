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

// Dispatched units/value + received value attributed to ONE component PO, GST-inclusive.
// Consolidation merges POs into shared jobs, so we attribute each job's ACTUAL dispatched units to this
// PO by its `sourceAllocations` ordered share (proportional). A non-consolidated job = 100% share. This
// splits shared/legacy challans (empty poNumbers) back to component POs instead of double-counting them.
export async function dispatchedForPo(orgId: string, poNumber: string, _clientGstin: string): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]
}> {
  const jobs = await ProductionJob.find({
    orgId, $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
  }).select('sourceAllocations').lean()
  if (!jobs.length) return { units: 0, value: 0, receivedValue: null, challanIds: [] }
  // This PO's ordered share of each job (1.0 when the job serves only this PO / has no allocations).
  const shareByJob = new Map<string, number>()
  for (const j of jobs) {
    const allocs = (j.sourceAllocations as { poNumber?: string; units?: number }[] | undefined) ?? []
    if (!allocs.length) { shareByJob.set(String(j._id), 1); continue }
    const total = allocs.reduce((s, a) => s + (Number(a.units) || 0), 0)
    const mine = allocs.filter(a => a.poNumber === poNumber).reduce((s, a) => s + (Number(a.units) || 0), 0)
    shareByJob.set(String(j._id), total > 0 ? mine / total : 0)
  }
  // Every dispatched challan carrying any of these jobs (matched by line.jobId — robust to empty poNumbers).
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, 'lines.jobId': { $in: jobs.map(j => j._id) } }).lean()
  let units = 0, value = 0, received = 0, anyGrn = false
  const challanIds: string[] = []
  for (const c of challans) {
    const mode = (c.gstMode as 'intra' | 'inter') ?? 'inter'
    const recon = (c as any).grnReconciliation
    const reconByIdx = new Map<number, number>(((recon?.lines as any[]) ?? []).map(rl => [Number(rl.challanLineIndex), Number(rl.receivedValue) || 0]))
    const poLines: { clientSku: string; batchCode?: string; dispatchedUnits: number; unitSellPrice: number; gstRate: number }[] = []
    let cReceived = 0, contributed = false
    ;(c.lines as any[]).forEach((l, idx) => {
      const share = shareByJob.get(String(l.jobId)) ?? 0
      if (share <= 0) return
      contributed = true
      const lu = (Number(l.dispatchedUnits) || 0) * share
      units += lu
      poLines.push({ clientSku: l.clientSku, batchCode: l.batchCode, dispatchedUnits: lu, unitSellPrice: l.unitSellPrice ?? 0, gstRate: l.gstRate ?? 0 })
      if (recon) cReceived += (reconByIdx.get(idx) ?? 0) * share
    })
    if (!contributed) continue
    challanIds.push(String(c._id))
    value += challanDispatchedValue(poLines, mode)
    if (recon) { received += cReceived; anyGrn = true }
  }
  return { units: round2(units), value: round2(value), receivedValue: anyGrn ? round2(received) : null, challanIds }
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
