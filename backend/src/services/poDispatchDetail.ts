import ProductionJob from '../models/ProductionJob'
import PackTally from '../models/PackTally'
import Task from '../models/Task'
import { draftForMemberPo, orderedForPoBySku, dispatchedToPo, dispatchedTotalByJob } from './dispatchOps'

// One production run behind a SKU line. A PO+SKU can be served by several runs — most often an
// original job plus the makeup child that covered its shortfall — but that split is a fact about how
// the units were PRODUCED, not about what's being shipped: ordered/dispatched/remaining are all
// properties of the PO+SKU. Runs stay in the payload because the challan still books per job (each
// carries its own packed cap) and because a run whose packing task is still open is the thing an
// operator cancels. They are NOT separate dispatch lines.
export interface PoDispatchRun {
  jobId: string; batchCode: string | null
  // Live PackTally sum for this run's terminal packing step — decision #10: count what's ACTUALLY been
  // packed, not job.packedUnits (which only exists once the task is marked complete, the exact thing
  // that makes a mostly-packed PO invisible to dispatch).
  packedSoFar: number
  // packedSoFar minus what this run has already shipped — the ceiling the allocator may draw from it,
  // and the same cap /finalize re-checks per job at commit.
  availableUnits: number
  taskOpen: boolean   // packing isn't marked done yet — a "loose job" the operator may cancel
  jobStatus: string
  isMakeup: boolean   // a makeup child covering an earlier run's shortfall
}

// One line per SKU on this PO — what the dispatcher actually decides about.
export interface PoDispatchLine {
  clientSku: string; productLabel: string
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  // What to pre-fill: everything packed and not yet shipped across this SKU's runs, capped at what the
  // PO still owes.
  suggestedUnits: number; packedSoFar: number
  runs: PoDispatchRun[]
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
  packSizeGrams: number | null; coo: string
}

export interface PoDispatchHeader {
  poNumber: string; clientGstin: string; clientName: string | null; draftId: string
}

// Spread `units` across a SKU's runs, oldest first, capped by each run's own available units. This is
// the ONLY place a dispatch quantity becomes per-job: the operator enters one number per SKU and the
// server decides which runs it draws from, so no caller can hand the same units to two runs.
export function allocateAcrossRuns(runs: PoDispatchRun[], units: number): { jobId: string; units: number }[] {
  const out: { jobId: string; units: number }[] = []
  let left = units
  for (const r of runs) {
    if (left <= 0) break
    const take = Math.min(left, Math.max(0, r.availableUnits))
    if (take > 0) { out.push({ jobId: r.jobId, units: take }); left -= take }
  }
  return left > 0 ? [] : out   // caller treats an empty result as "not enough packed to cover it"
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
    // Oldest first: the allocator draws from runs top-down, so the original job is offered before the
    // makeup child that followed it (FIFO — and it keeps the run list stable between reloads).
  }).select('clientSku product batchCode packSizeGrams unitSellPrice hsn gstRate coo status parentJobId')
    .sort({ createdAt: 1 }).lean()

  const jobIds = jobs.map(j => String(j._id))
  const [tallyRows, taskRows, dispatchedByJob] = jobIds.length ? await Promise.all([
    PackTally.find({ orgId, jobId: { $in: jobIds }, taskType: 'packer_box_and_carton' }).select('jobId count').lean(),
    Task.find({ orgId, jobId: { $in: jobIds }, taskType: 'packer_box_and_carton' }).select('jobId status').lean(),
    dispatchedTotalByJob(orgId, jobIds),
  ]) : [[], [], new Map<string, number>()]
  const packedByJob = new Map<string, number>()
  for (const t of tallyRows) { const k = String(t.jobId); packedByJob.set(k, (packedByJob.get(k) ?? 0) + (Number(t.count) || 0)) }
  const taskOpenByJob = new Map(taskRows.map(t => [String(t.jobId), t.status !== 'done']))

  // Group the runs under their SKU, preserving the oldest-first order the query returned.
  const bySku = new Map<string, PoDispatchLine>()
  for (const j of jobs) {
    const sku = j.clientSku as string
    if (!sku) continue
    const jobId = String(j._id)
    const packedSoFar = packedByJob.get(jobId) ?? 0
    const run: PoDispatchRun = {
      jobId, batchCode: (j.batchCode as string) ?? null, packedSoFar,
      availableUnits: Math.max(0, packedSoFar - (dispatchedByJob.get(jobId) ?? 0)),
      taskOpen: taskOpenByJob.get(jobId) ?? false,
      jobStatus: j.status as string,
      isMakeup: !!(j as { parentJobId?: unknown }).parentJobId,
    }
    const existing = bySku.get(sku)
    if (existing) {
      existing.runs.push(run)
      existing.packedSoFar += packedSoFar
      // Pricing lives on the job; sibling runs of one SKU carry the same values, but a run created
      // before pricing was set can be null — take the first run that actually has each field.
      existing.unitSellPrice ??= (j.unitSellPrice as number) ?? null
      existing.hsn ??= (j.hsn as string) ?? null
      existing.gstRate ??= (j.gstRate as number) ?? null
      existing.packSizeGrams ??= (j.packSizeGrams as number) ?? null
      continue
    }
    const orderedTotal = ordered.get(sku) ?? 0
    const dispatchedTotal = dispatched.get(sku) ?? 0
    bySku.set(sku, {
      clientSku: sku, productLabel: (j.product as string) ?? sku,
      orderedUnits: orderedTotal, dispatchedUnits: dispatchedTotal,
      remainingUnits: Math.max(0, orderedTotal - dispatchedTotal),
      suggestedUnits: 0, packedSoFar, runs: [run],
      unitSellPrice: (j.unitSellPrice as number) ?? null, hsn: (j.hsn as string) ?? null, gstRate: (j.gstRate as number) ?? null,
      packSizeGrams: (j.packSizeGrams as number) ?? null, coo: (j.coo as string) ?? 'India',
    })
  }

  const lines = [...bySku.values()]
  for (const l of lines) {
    const available = l.runs.reduce((s, r) => s + r.availableUnits, 0)
    l.suggestedUnits = Math.max(0, Math.min(l.remainingUnits, available))
  }
  return {
    header: { poNumber, clientGstin, clientName: (draft.get('clientName') as string) ?? null, draftId: String(draft._id) },
    lines,
  }
}
