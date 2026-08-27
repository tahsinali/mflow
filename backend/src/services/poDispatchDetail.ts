import ProductionJob from '../models/ProductionJob'
import PackTally from '../models/PackTally'
import Task from '../models/Task'
import { draftForMemberPo, orderedForPoBySku, dispatchedToPo } from './dispatchOps'

// One line per job attributed to this PO (a PO can have more than one job per SKU — e.g. a makeup
// child after an earlier shortfall — each job dispatches as its own line, same as every other
// dispatch surface in the app).
export interface PoDispatchLine {
  jobId: string; clientSku: string; productLabel: string; batchCode: string | null
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  // Live PackTally sum for this job's terminal packing step, capped at remaining — decision #10:
  // suggest from what's ACTUALLY been packed so far, not job.packedUnits (which only exists once the
  // task is marked complete, the exact thing that makes a mostly-packed PO invisible to dispatch).
  suggestedUnits: number; packedSoFar: number
  taskOpen: boolean   // the packing task isn't marked done yet — a "loose job" the operator may cancel
  jobStatus: string
  // This job is a makeup child covering an earlier job's shortfall. It inherits the parent's
  // sourceAllocations, so parent and child appear as SEPARATE rows carrying the SAME per-SKU
  // ordered/dispatched/remaining totals — the UI needs this to show them as one shared budget.
  isMakeup: boolean
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
  packSizeGrams: number | null; coo: string
}

export interface PoDispatchHeader {
  poNumber: string; clientGstin: string; clientName: string | null; draftId: string
}

export async function getPoDispatchLines(orgId: string, poNumber: string, clientGstin: string): Promise<{ header: PoDispatchHeader; lines: PoDispatchLine[] }> {
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) throw new Error('po_not_found')
  const ordered = orderedForPoBySku(draft, poNumber)
  const dispatched = await dispatchedToPo(orgId, poNumber, clientGstin)

  const jobs = await ProductionJob.find({
    orgId, clientGstin,
    $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
    status: { $nin: ['cancelled', 'superseded'] },
    // Oldest first: sibling rows for one SKU split a single shared remaining-units budget, and the UI
    // allocates it top-down — so the original job must be offered before its makeup child (FIFO).
  }).select('clientSku product batchCode packSizeGrams unitSellPrice hsn gstRate coo status parentJobId')
    .sort({ createdAt: 1 }).lean()

  const jobIds = jobs.map(j => String(j._id))
  const [tallyRows, taskRows] = jobIds.length ? await Promise.all([
    PackTally.find({ orgId, jobId: { $in: jobIds }, taskType: 'packer_box_and_carton' }).select('jobId count').lean(),
    Task.find({ orgId, jobId: { $in: jobIds }, taskType: 'packer_box_and_carton' }).select('jobId status').lean(),
  ]) : [[], []]
  const packedByJob = new Map<string, number>()
  for (const t of tallyRows) { const k = String(t.jobId); packedByJob.set(k, (packedByJob.get(k) ?? 0) + (Number(t.count) || 0)) }
  const taskOpenByJob = new Map(taskRows.map(t => [String(t.jobId), t.status !== 'done']))

  const lines: PoDispatchLine[] = []
  for (const j of jobs) {
    const sku = j.clientSku as string
    if (!sku) continue
    const orderedTotal = ordered.get(sku) ?? 0
    const dispatchedTotal = dispatched.get(sku) ?? 0
    const remaining = Math.max(0, orderedTotal - dispatchedTotal)
    const packedSoFar = packedByJob.get(String(j._id)) ?? 0
    lines.push({
      jobId: String(j._id), clientSku: sku, productLabel: (j.product as string) ?? sku, batchCode: (j.batchCode as string) ?? null,
      orderedUnits: orderedTotal, dispatchedUnits: dispatchedTotal, remainingUnits: remaining,
      suggestedUnits: Math.max(0, Math.min(remaining, packedSoFar)), packedSoFar,
      taskOpen: taskOpenByJob.get(String(j._id)) ?? false,
      jobStatus: j.status as string,
      isMakeup: !!(j as { parentJobId?: unknown }).parentJobId,
      unitSellPrice: (j.unitSellPrice as number) ?? null, hsn: (j.hsn as string) ?? null, gstRate: (j.gstRate as number) ?? null,
      packSizeGrams: (j.packSizeGrams as number) ?? null, coo: (j.coo as string) ?? 'India',
    })
  }
  return {
    header: { poNumber, clientGstin, clientName: (draft.get('clientName') as string) ?? null, draftId: String(draft._id) },
    lines,
  }
}
