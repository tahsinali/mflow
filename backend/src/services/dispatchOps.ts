import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import PoCloseout from '../models/PoCloseout'
import PoDraft from '../models/PoDraft'
import { memberPosFromDraft, dispatchedForPo, computeMlot } from './poCloseout'
import { cancelJobWithCleanup } from './makeup'

const DISPATCHED = ['dispatched', 'reconciled', 'discrepancy'] as const

export const poKey = (poNumber: string, clientGstin: string) => `${poNumber}|||${clientGstin}`

// Units already dispatched per (member PO, clientSku), for MANY POs in at most two queries — THE
// attribution rule; dispatchedToPo below is the one-PO view of it. A challan can be CONSOLIDATED across
// several POs (poNumbers has many entries), and a line carries only its jobId — so each line is
// attributed to the PO(s) its job serves, and counted for a PO only when its job serves that PO.
// (Summing every line of any challan that merely CONTAINS a PO over-credited it with the other POs'
// units — a consolidated 5-PO challan made a makeup job look fully dispatched and vanish from dispatch.)
export async function dispatchedByPo(
  orgId: string, pos: { poNumber: string; clientGstin: string }[],
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>()
  if (!pos.length) return out
  const wanted = new Set(pos.map(p => poKey(p.poNumber, p.clientGstin)))
  const challans = await Challan.find({
    orgId, status: { $in: DISPATCHED },
    clientGstin: { $in: [...new Set(pos.map(p => p.clientGstin))] },
    poNumbers: { $in: [...new Set(pos.map(p => p.poNumber))] },
  }).select('lines poNumbers clientGstin').lean()
  // Drop job-LESS lines (jobId: null) — GRN-recognized late shipments book a line with no production job
  // (see grnDispatchRecognition). Leaving them in would feed "null" into the ObjectId `$in` below and throw
  // a CastError (500). They are attributed by the challan's PO tag instead (below).
  const jobIds = [...new Set(challans.flatMap(c => (c.lines as any[]).map(l => l.jobId).filter(Boolean).map(String)))]
  const jobs = jobIds.length ? await ProductionJob.find({ orgId, _id: { $in: jobIds } }).select('poNumber sourceAllocations').lean() : []
  const jobPos = new Map<string, string[]>()
  for (const j of jobs) {
    const allocs = (j.sourceAllocations as any[]) ?? []
    jobPos.set(String(j._id), allocs.length ? allocs.map(a => a.poNumber) : [(j as any).poNumber])
  }
  for (const c of challans) {
    const cpos = (c.poNumbers as string[]) ?? []
    for (const poNumber of cpos) {
      const k = poKey(poNumber, String(c.clientGstin))
      if (!wanted.has(k)) continue
      for (const l of (c.lines as any[])) {
        // A line with no job is attributed by the CHALLAN's own PO tag. Dispatch is recorded against the
        // order now, so most lines carry no job at all, and walking job -> PO would drop every one of
        // them — the PO would read as never delivered no matter how much shipped. Only trust the tag when
        // the challan names this PO alone; a legacy multi-PO challan must not credit its units to each.
        if (!l.jobId) { if (cpos.length !== 1) continue }
        else if (!(jobPos.get(String(l.jobId)) ?? []).includes(poNumber)) continue
        const m = out.get(k) ?? new Map<string, number>()
        out.set(k, m)
        m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
      }
    }
  }
  return out
}

// Units already dispatched to ONE PO, keyed by clientSku.
export async function dispatchedToPo(orgId: string, poNumber: string, clientGstin: string): Promise<Map<string, number>> {
  return (await dispatchedByPo(orgId, [{ poNumber, clientGstin }])).get(poKey(poNumber, clientGstin)) ?? new Map()
}

// That PO's ordered units per clientSku, from the run draft's sourcePos.
export function orderedForPoBySku(draft: any, poNumber: string): Map<string, number> {
  const sp = ((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber)
  const lines = sp ? sp.lines : (draft.get('poNumber') === poNumber ? draft.get('lines') : [])
  const m = new Map<string, number>()
  for (const l of (lines as any[]) ?? []) m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.qty) || 0))
  return m
}

// Units dispatched across ALL dispatched challans, keyed by jobId.
export async function dispatchedTotalByJob(orgId: string, jobIds: string[]): Promise<Map<string, number>> {
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED }, 'lines.jobId': { $in: jobIds } }).select('lines').lean()
  const m = new Map<string, number>()
  const want = new Set(jobIds)
  for (const c of challans) for (const l of (c.lines as any[])) { const j = String(l.jobId); if (want.has(j)) m.set(j, (m.get(j) ?? 0) + (Number(l.dispatchedUnits) || 0)) }
  return m
}

export async function isPoClosed(orgId: string, poNumber: string, clientGstin: string): Promise<boolean> {
  return !!(await PoCloseout.exists({ orgId, poNumber, clientGstin }))
}

// The run draft that lists this member PO — either as one of its sourcePos, or (legacy single-PO
// drafts, no sourcePos array) as the draft's own poNumber.
export async function draftForMemberPo(orgId: string, poNumber: string, clientGstin: string) {
  return PoDraft.findOne({
    orgId,
    status: { $ne: 'discarded' },
    $or: [
      { 'sourcePos.poNumber': poNumber, 'sourcePos.clientGstin': clientGstin },
      { poNumber, clientGstin, sourcePos: { $exists: false } },
    ],
  })
}

// Set a job's dispatchState from CUMULATIVE dispatched units across ALL its dispatched challans (fixes the
// per-single-challan bug that left consolidated jobs stuck at partially_dispatched).
export async function refreshJobDispatchState(orgId: string, jobId: string): Promise<void> {
  const job = await ProductionJob.findById(jobId)
  if (!job || String(job.get('orgId')) !== orgId) return
  const total = (await dispatchedTotalByJob(orgId, [jobId])).get(jobId) ?? 0
  const packed = Number(job.get('packedUnits')) || 0
  const full = total >= packed && packed > 0
  const anyChallan = await Challan.findOne({ orgId, status: { $in: DISPATCHED }, 'lines.jobId': jobId }).select('_id').lean()
  job.set({
    dispatchState: total <= 0 ? 'not_dispatched' : full ? 'dispatched' : 'partially_dispatched',
    ...(anyChallan ? { challanId: anyChallan._id } : {}),
    ...(full ? { status: 'dispatched' } : {}),
  })
  await job.save()
}

// Close ONE member PO: write its immutable PoCloseout snapshot, cancel its single-PO open jobs, and if it
// was the run's last open member PO, complete the run.
// keepCompletedJobs: leave a COMPLETED job (made, not dispatched) alone — the automatic expiry close and the bulk
// close must not touch stock built for it; only jobs never finished are cancelled.
export async function closeMemberPo(orgId: string, draftId: string, poNumber: string, clientGstin: string, uid: string = 'system', now: Date = new Date(), closeNote?: string, opts: { keepCompletedJobs?: boolean } = {}): Promise<void> {
  const draft = await PoDraft.findOne({ _id: draftId, orgId })
  if (!draft) return
  const member = memberPosFromDraft(draft).find(m => m.poNumber === poNumber && m.clientGstin === clientGstin)
  if (member) {
    const d = await dispatchedForPo(orgId, poNumber, clientGstin)
    const mlot = computeMlot({ orderedValue: member.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue })
    await PoCloseout.updateOne({ orgId, poNumber, clientGstin }, { $set: {
      clientName: draft.get('clientName'), closeReason: 'all_dispatched', closeNote: closeNote ?? null, closedAt: now, closedBy: uid, runPoLabel: draft.get('poNumber'), sourceRunDraftId: draft._id,
      orderedUnits: member.orderedUnits, orderedValue: member.orderedValue, dispatchedUnits: d.units, dispatchedValue: d.value,
      receivedValue: d.receivedValue, dispatchGap: mlot.dispatchGap, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal, challanIds: d.challanIds,
    } }, { upsert: true })
  }
  // Cancel this PO's SINGLE-PO open jobs (jobs whose allocation is only this PO), not yet fully
  // dispatched. Full cleanup (expire the job's floor tasks + reverse the parent's makeup accounting for
  // a makeup child), not a bare status flip — a closed-short makeup child must leave nothing behind.
  const jobIds = ((draft.get('createdJobIds') as any[]) ?? []).filter(Boolean)
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId, status: { $in: opts.keepCompletedJobs ? ['pending', 'in_progress', 'qc_hold'] : ['pending', 'in_progress', 'qc_hold', 'completed'] } })
  for (const j of jobs) {
    const allocs = ((j.get('sourceAllocations') as any[]) ?? []).map(a => a.poNumber)
    const onlyThisPo = allocs.length ? allocs.every(p => p === poNumber) : j.get('poNumber') === poNumber
    if (j.get('dispatchState') !== 'dispatched' && onlyThisPo) await cancelJobWithCleanup(orgId, j, uid, 'po_closed')
  }
  // Complete the run when every member PO now has a closeout.
  const members = memberPosFromDraft(draft)
  const closedCount = await PoCloseout.countDocuments({
    orgId,
    $or: members.map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin })),
  })
  // A run still in review counts too: once every member PO is closed it is no longer an open order anywhere.
  if (closedCount >= members.length) await PoDraft.updateOne({ _id: draft._id, status: { $in: ['created', 'review'] } }, { $set: { status: 'completed' } })
}

export interface DispatchEntry { jobId: string; poNumber: string; clientSku: string; entered: number; remainingOrdered: number; remainingPacked: number }
export interface DispatchViolation { poNumber: string; clientSku: string; reason: 'over_ordered' | 'over_packed'; limit: number; entered: number }

// Cap 1 (per-PO): sum of entered per PO+SKU <= remainingOrdered for that PO+SKU. SUMMED, not per line
// -- several JOBS can serve one PO+SKU (a makeup child copies its parent's sourceAllocations), so each
// line saw the FULL remaining as its own budget and two 294-unit lines both passed a 294-unit order.
// remainingOrdered is a property of the PO+SKU, so every entry in a group carries the same number.
// Cap 2 (production): sum of entered per JOB across its POs <= that job's remainingPacked. Cap 2 is
// keyed by JOB, not SKU -- several jobs can share a clientSku (e.g. many 5 kg orders), and each has its
// own packed cap; keying by SKU wrongly summed them together and false-flagged "over packed" when
// dispatching same-SKU jobs in one batch.
export function validateDispatchLines(entries: DispatchEntry[]): { ok: boolean; violations: DispatchViolation[] } {
  const violations: DispatchViolation[] = []
  const byPoSku = new Map<string, { sum: number; ordered: number; poNumber: string; clientSku: string }>()
  for (const e of entries) {
    const g = byPoSku.get(`${e.poNumber}|||${e.clientSku}`) ?? { sum: 0, ordered: e.remainingOrdered, poNumber: e.poNumber, clientSku: e.clientSku }
    g.sum += e.entered
    byPoSku.set(`${e.poNumber}|||${e.clientSku}`, g)
  }
  for (const [, g] of byPoSku) {
    if (g.sum > g.ordered) violations.push({ poNumber: g.poNumber, clientSku: g.clientSku, reason: 'over_ordered', limit: g.ordered, entered: g.sum })
  }
  const byJob = new Map<string, { sum: number; packed: number; clientSku: string }>()
  for (const e of entries) { const g = byJob.get(e.jobId) ?? { sum: 0, packed: e.remainingPacked, clientSku: e.clientSku }; g.sum += e.entered; byJob.set(e.jobId, g) }
  for (const [, g] of byJob) if (g.sum > g.packed) violations.push({ poNumber: '*', clientSku: g.clientSku, reason: 'over_packed', limit: g.packed, entered: g.sum })
  return { ok: violations.length === 0, violations }
}
