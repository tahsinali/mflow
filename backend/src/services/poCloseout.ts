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

// Split `total` WHOLE units across weighted buckets so each gets an integer and they sum EXACTLY to total
// (largest-remainder / Hamilton method). No PO ever gets a fractional SKU. Deterministic: remainder units
// go to the largest fractional parts, ties broken by input order.
export function allocateWhole(total: number, weights: number[]): number[] {
  const W = weights.reduce((s, w) => s + w, 0)
  if (!(total > 0) || W <= 0) return weights.map(() => 0)
  const t = Math.round(total)
  const raw = weights.map(w => (t * w) / W)
  const out = raw.map(Math.floor)
  let rem = t - out.reduce((s, f) => s + f, 0)
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (let k = 0; k < order.length && rem > 0; k++) { out[order[k].i]++; rem-- }
  return out
}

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
// Consolidation merges POs into shared jobs. We work from each job's TOTAL actual dispatched units (summed
// across its challan lines — so split per-PO challans AND legacy shared challans both come out right), then
// allocate those WHOLE units to component POs by their sourceAllocations order (integer, largest-remainder
// — never a fractional SKU). A non-consolidated job goes 100% to its PO.
export async function dispatchedForPo(orgId: string, poNumber: string, _clientGstin: string): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]
}> {
  const jobs = await ProductionJob.find({
    orgId, $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
  }).select('sourceAllocations').lean()
  if (!jobs.length) return { units: 0, value: 0, receivedValue: null, challanIds: [] }
  const jobIdSet = new Set(jobs.map(j => String(j._id)))
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, 'lines.jobId': { $in: jobs.map(j => j._id) } }).lean()
  // Attribute dispatched units to THIS PO. Two challan shapes coexist:
  //  - PO-TAGGED (the rebuild's model): the challan names its PO(s) in `poNumbers`, so its line units belong
  //    to the named PO directly — credit them as-is. A challan tagged for OTHER POs is skipped here.
  //  - UNTAGGED (legacy: `poNumbers` empty): a combined lot with no per-PO info — split the job's untagged
  //    total across the job's ordered allocations (Hamilton) and take this PO's whole-unit share.
  // Splitting the job total by ordered ratio for tagged per-PO challans (the old behaviour) was wrong: it
  // re-diluted an explicitly-dispatched PO (e.g. 50 shipped to one PO of a 100/50 job read as 17).
  type Acc = { tagged: number; untagged: number; price: number; gst: number; recvTagged: number; recvUntagged: number; hasRecon: boolean }
  const byJob = new Map<string, Acc>()
  const challanIds = new Set<string>()
  for (const c of challans) {
    const cPos = ((c as any).poNumbers as string[] | undefined) ?? []
    if (cPos.length > 0 && !cPos.includes(poNumber)) continue                 // a per-PO challan for another PO
    const recon = (c as any).grnReconciliation
    const reconByIdx = new Map<number, number>(((recon?.lines as any[]) ?? []).map(rl => [Number(rl.challanLineIndex), Number(rl.receivedValue) || 0]))
    ;(c.lines as any[]).forEach((l, idx) => {
      const jid = String(l.jobId)
      if (!jobIdSet.has(jid)) return
      const u = Number(l.dispatchedUnits) || 0
      const acc = byJob.get(jid) ?? { tagged: 0, untagged: 0, price: 0, gst: 0, recvTagged: 0, recvUntagged: 0, hasRecon: false }
      acc.price = Number(l.unitSellPrice) || 0
      acc.gst = Number(l.gstRate) || 0
      const rv = reconByIdx.get(idx) ?? 0
      if (cPos.length > 0) {
        // Tagged and names this PO. Single-PO challan (the norm) → full credit; a multi-PO tagged challan
        // splits its own units across the named POs by ordered share.
        if (cPos.length === 1) { acc.tagged += u; if (recon) { acc.recvTagged += rv; acc.hasRecon = true } }
        else {
          const allocs = ((jobs.find(j => String(j._id) === jid)?.sourceAllocations as any[]) ?? [])
          const named = cPos.map(p => allocs.filter(a => a.poNumber === p).reduce((s, a) => s + (Number(a.units) || 0), 0))
          const whole = allocateWhole(u, named)
          const share = whole[cPos.indexOf(poNumber)] ?? 0
          acc.tagged += share
          if (recon) { acc.recvTagged += rv * (u > 0 ? share / u : 0); acc.hasRecon = true }
        }
      } else {
        acc.untagged += u
        if (recon) { acc.recvUntagged += rv; acc.hasRecon = true }
      }
      byJob.set(jid, acc)
      challanIds.add(String(c._id))
    })
  }
  let units = 0, value = 0, received = 0, anyGrn = false
  for (const j of jobs) {
    const jid = String(j._id)
    const acc = byJob.get(jid)
    if (!acc) continue
    const allocs = (j.sourceAllocations as { poNumber?: string; units?: number }[] | undefined) ?? []
    // Untagged legacy units split by ordered share (job serving only this PO → all of it).
    let untaggedShare = 0
    if (acc.untagged > 0) {
      if (!allocs.length) untaggedShare = acc.untagged
      else {
        const whole = allocateWhole(acc.untagged, allocs.map(a => Number(a.units) || 0))
        untaggedShare = allocs.reduce((s, a, i) => s + (a.poNumber === poNumber ? whole[i] : 0), 0)
      }
    }
    const untaggedRecvScale = acc.untagged > 0 ? untaggedShare / acc.untagged : 0
    const myUnits = acc.tagged + untaggedShare
    if (myUnits <= 0) continue
    units += myUnits
    value += challanDispatchedValue([{ clientSku: '', dispatchedUnits: myUnits, unitSellPrice: acc.price, gstRate: acc.gst }], 'inter')
    if (acc.hasRecon) { received += acc.recvTagged + acc.recvUntagged * untaggedRecvScale; anyGrn = true }
  }
  return { units: round2(units), value: round2(value), receivedValue: anyGrn ? round2(received) : null, challanIds: [...challanIds] }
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
