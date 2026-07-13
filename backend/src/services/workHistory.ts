import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'

// A worker's completed-task history row: what they worked on, when, how much they made, and where
// the goods ended up. Attribution is `Task.assignedTo` (the worker who claimed + completed it — kept
// on the task after completion). Quantity produced is read from completionData (what was entered at
// completion), with a fallback to the job's denormalized totals.

export interface WorkHistoryRow {
  taskId: string
  jobId: string
  taskType: string
  taskLabel: string
  completedAt: string | null
  durationMinutes: number | null
  jobShortId: string | null
  product: string | null
  grainVariety: string | null
  poNumbers: string[]
  producedLabel: string | null
  producedQty: number | null
  producedUnit: 'kg' | 'units' | null
  goodsStatus: string
  goodsDispatched: boolean
}

export interface WorkHistoryFilters {
  userId: string
  from?: Date | null
  to?: Date | null
  po?: string | null
  shortId?: string | null
  product?: string | null
}

const TASK_LABELS: Record<string, string> = {
  miller_milling: 'Milling',
  siever_sieve_run: 'Sieve run',
  packer_code_all_pouches: 'Batch-code pouches',
  packer_apply_labels: 'Apply labels',
  packer_fill_pouches: 'Fill pouches',
  packer_seal_pouches: 'Seal pouches',
  packer_box_and_carton: 'Box & carton',
  qm_release_batch_code: 'Release batch code',
  qm_grain_inspection: 'Grain inspection',
  qm_final_inspection: 'Final inspection',
  dispatch_prepare: 'Prepare dispatch',
}

function taskLabel(taskType: string): string {
  return TASK_LABELS[taskType] ?? taskType.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

// Produced quantity from completionData (mirrors the floor card's "done summary"), with job fallbacks.
function produced(task: any, job: any): { label: string | null; qty: number | null; unit: 'kg' | 'units' | null } {
  const cd = (task.completionData || {}) as Record<string, unknown>
  const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : null }
  const none = { label: null, qty: null, unit: null as 'kg' | 'units' | null }
  const units = (x: number, verb: string) => ({ label: `${x.toLocaleString('en-IN')} units ${verb}`, qty: x, unit: 'units' as const })
  const kg = (x: number, verb: string) => ({ label: `${Math.round(x).toLocaleString('en-IN')} kg ${verb}`, qty: Math.round(x), unit: 'kg' as const })
  switch (task.taskType) {
    case 'packer_code_all_pouches': { const t = n(cd.total); return t ? units(t, 'coded') : none }
    case 'packer_apply_labels': { const t = n(cd.total); return t ? units(t, 'labelled') : none }
    case 'packer_fill_pouches': { const t = n(cd.total); return t ? units(t, 'filled') : none }
    case 'packer_seal_pouches': { const t = n(cd.total); return t ? units(t, 'sealed') : none }
    case 'packer_box_and_carton': { const f = n(cd.filledUnits) ?? n(job?.packedUnits); return f ? units(f, 'packed') : none }
    case 'miller_milling': { const k = n(cd.milledTotalKg) ?? n(job?.milledTotalKg); return k ? kg(k, 'milled') : none }
    case 'siever_sieve_run': { const k = n(cd.sievedKg) ?? n(cd.flourKg); return k ? kg(k, 'sieved') : none }
    default: return none
  }
}

function poNumbersOf(job: any): string[] {
  const allocs = (job?.sourceAllocations as Array<{ poNumber?: string }> | undefined) ?? []
  const fromAllocs = [...new Set(allocs.map((a) => a.poNumber).filter(Boolean) as string[])]
  if (fromAllocs.length) return fromAllocs
  return job?.poNumber ? [String(job.poNumber)] : []
}

const DISPATCHED_STATES = new Set(['dispatched', 'completed'])

export async function computeWorkHistory(orgId: string, f: WorkHistoryFilters): Promise<WorkHistoryRow[]> {
  const q: Record<string, unknown> = { orgId, assignedTo: f.userId, status: 'done' }
  if (f.from || f.to) {
    const range: Record<string, Date> = {}
    if (f.from) range.$gte = f.from
    if (f.to) range.$lt = f.to
    q.completedAt = range
  }
  const tasks = await Task.find(q)
    .select('taskType completedAt durationMinutes completionData jobId assignedTo')
    .sort({ completedAt: -1 })
    .limit(2000)
    .lean()

  const jobIds = [...new Set(tasks.map((t) => String((t as any).jobId)).filter(Boolean))]
  const jobs = await ProductionJob.find({ _id: { $in: jobIds } })
    .select('shortId product grainVariety status poNumber sourceAllocations packedUnits milledTotalKg')
    .lean()
  const jobById = new Map(jobs.map((j) => [String(j._id), j]))

  const poF = f.po?.trim().toLowerCase() || ''
  const shortF = f.shortId?.trim().toLowerCase() || ''
  const prodF = f.product?.trim().toLowerCase() || ''

  const rows: WorkHistoryRow[] = []
  for (const t of tasks as any[]) {
    const job = jobById.get(String(t.jobId))
    const pos = poNumbersOf(job)
    const shortId = (job?.shortId as string | undefined) ?? null
    const product = (job?.product as string | undefined) ?? null
    // job-scoped filters
    if (poF && !pos.some((p) => p.toLowerCase().includes(poF))) continue
    if (shortF && !(shortId ?? '').toLowerCase().includes(shortF)) continue
    if (prodF && !(product ?? '').toLowerCase().includes(prodF)) continue

    const p = produced(t, job)
    const status = (job?.status as string | undefined) ?? 'unknown'
    rows.push({
      taskId: String(t._id),
      jobId: String(t.jobId),
      taskType: t.taskType,
      taskLabel: taskLabel(t.taskType),
      completedAt: t.completedAt ? new Date(t.completedAt).toISOString() : null,
      durationMinutes: typeof t.durationMinutes === 'number' ? t.durationMinutes : null,
      jobShortId: shortId,
      product,
      grainVariety: (job?.grainVariety as string | undefined) ?? null,
      poNumbers: pos,
      producedLabel: p.label,
      producedQty: p.qty,
      producedUnit: p.unit,
      goodsStatus: status,
      goodsDispatched: DISPATCHED_STATES.has(status),
    })
  }
  return rows
}
