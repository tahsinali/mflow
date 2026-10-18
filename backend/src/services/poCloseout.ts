import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import GrnReceipt from '../models/GrnReceipt'
import { challanDispatchedValue } from './grnReconcile'
import { attributedDispatchLines } from './dispatchAttribution'

export interface MlotInput { orderedValue: number; dispatchedValue: number; receivedValue: number | null }
export interface Mlot { dispatchGap: number; reconGap: number | null; mlotTotal: number }

// Shortfall-only: each gap clamps at 0 so GRN excess / over-dispatch never shows as negative MLOT.
export function computeMlot({ orderedValue, dispatchedValue, receivedValue }: MlotInput): Mlot {
  const dispatchGap = Math.max(0, round2(orderedValue - dispatchedValue))
  const reconGap = receivedValue == null ? null : Math.max(0, round2(dispatchedValue - receivedValue))
  return { dispatchGap, reconGap, mlotTotal: round2(dispatchGap + (reconGap ?? 0)) }
}

function round2(n: number): number { return Math.round(n * 100) / 100 }

export interface MemberPo { poNumber: string; clientGstin: string; orderedUnits: number; orderedValue: number }

// Ordered units/value per individual member PO, GST-inclusive, from the run draft's sourcePos.
// Legacy single-PO drafts (no sourcePos) fall back to the draft's own lines.
export function memberPosFromDraft(draft: any): MemberPo[] {
  const gstin = draft.get('clientGstin') as string
  const sourcePos = (draft.get('sourcePos') as any[] | undefined)
  const rows = sourcePos?.length
    ? sourcePos.map(sp => ({ poNumber: sp.poNumber as string, clientGstin: (sp.clientGstin as string) ?? gstin, lines: sp.lines as any[] }))
    : [{ poNumber: draft.get('poNumber') as string, clientGstin: gstin, lines: (draft.get('lines') as any[]) ?? [] }]
  // A manual-create draft starts as an empty member with no poNumber yet (filled in later via the
  // review-queue editor). Drop it here — it isn't a real PO, and every caller (closeouts, dispatch
  // history, GRN matching) treats poNumber as a non-empty match key.
  return rows.filter(r => r.poNumber && String(r.poNumber).trim()).map(r => {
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
//
// `units`/`value`/`receivedValue`/`challanIds` are always LIFETIME totals — MLOT math (dispatch gap =
// ordered − dispatched; recon gap = dispatched − received) needs the whole-PO figures or it misreports the
// gap. `window`, if given, additionally returns `windowedValue` — dispatched value from lines whose challan
// fell within [from, to] (inclusive) — for period-scoped display (e.g. Dispatch History's date filter)
// without disturbing the MLOT inputs.
export async function dispatchedForPo(orgId: string, poNumber: string, clientGstin: string, window?: { from?: Date; to?: Date }): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]; windowedValue: number | null
}> {
  const gr = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('reconciliation grns').lean() as any
  const receivedValue = gr && (gr.grns as any[])?.length ? round2(Number(gr.reconciliation?.totalReceivedValue) || 0) : null
  // Attribution now flows through the shared helper (single-PO challans + legacy multi-PO/untagged
  // recovered by the per-line jobId → job.poNumber link; merged-job lines on multi-PO challans stay
  // excluded so no PO is ever credited another's units).
  const attributed = await attributedDispatchLines(orgId, poNumber)
  const fromMs = window?.from?.getTime(), toMs = window?.to?.getTime()
  const windowSet = fromMs != null || toMs != null
  let units = 0, value = 0, wValue = 0
  const challanIds = new Set<string>()
  for (const l of attributed) {
    if (l.dispatchedUnits <= 0) continue
    challanIds.add(l.challanId)
    const lineValue = challanDispatchedValue([{ clientSku: '', dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice, gstRate: l.gstRate }], 'inter')
    units += l.dispatchedUnits
    value += lineValue
    if (windowSet) {
      const inWindow = (fromMs == null || (l.dispatchedAt != null && l.dispatchedAt >= fromMs)) && (toMs == null || (l.dispatchedAt != null && l.dispatchedAt <= toMs))
      if (inWindow) wValue += lineValue
    }
  }
  return { units: round2(units), value: round2(value), receivedValue, challanIds: [...challanIds], windowedValue: windowSet ? round2(wValue) : null }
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

// A closed PO still takes dispatches and GRNs (Tahsin 2026-10-18: people close a PO before its GRN is in, and
// nothing is gained by refusing what follows). After either lands, bring the close record's figures up to date —
// shipped units/value, received value, both gaps and MLOT. What was ordered, and who closed it, when and why,
// stay as they were. No-op if the PO isn't closed.
export async function refreshCloseoutReconForPo(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const snap = await PoCloseout.findOne({ orgId, poNumber, clientGstin })
  if (!snap) return
  const d = await dispatchedForPo(orgId, poNumber, clientGstin)
  const mlot = computeMlot({ orderedValue: snap.get('orderedValue'), dispatchedValue: d.value, receivedValue: d.receivedValue })
  snap.set({
    dispatchedUnits: d.units, dispatchedValue: d.value, challanIds: d.challanIds,
    receivedValue: d.receivedValue, dispatchGap: mlot.dispatchGap, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal,
  })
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
