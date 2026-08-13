import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import SystemFlag from '../models/SystemFlag'
import QualitySpec from '../models/QualitySpec'
import { evaluateReadings, specSubjectForTask, type LoadedSpec } from './qualitySpec'
import { isQualityFlag } from '../constants/flagTaxonomy'
import { PARAMETERS_BY_KEY } from '../constants/qualityParameters'

// Everything the Quality dashboard shows. Assembled server-side so the page is one fetch and the
// numbers can't drift between panels.

// A batch does not have one quality result — it passes distinct checkpoints, each with its own
// verdict, performer and readings. Flattening them loses what an auditor traces and would describe a
// batch differently from the trace report. Order is production order.
export const CHECKPOINTS: { taskType: string; label: string; note?: string }[] = [
  { taskType: 'qm_grain_inspection', label: 'Grain inspection' },
  { taskType: 'qm_incoming_goods_check', label: 'Incoming goods check' },
  { taskType: 'qm_trial_psd_check', label: 'Trial PSD', note: 'advisory' },
  { taskType: 'siever_sieve_run', label: 'Sieve run', note: 'in-process' },
  { taskType: 'qm_flour_moisture_test', label: 'Intermediate goods', note: 'pre-packing gate' },
  { taskType: 'qm_qc_gate_2', label: 'QC gate', note: 'finished goods' },
]
const CHECKPOINT_TYPES = CHECKPOINTS.map(c => c.taskType)
// Phase 2B: new jobs run the finished-goods QC (release checks + metal-detection CCP) INLINE on the
// terminal Pack card, so there is no separate qm_qc_gate_2 task. The batch view falls back to the Pack
// card for the "QC gate" checkpoint (see batchFor), so it must be loaded — but it is a PACKER task, so
// it is deliberately kept OUT of CHECKPOINT_TYPES, which drives the quality-TEAM performance report.
const BATCH_QC_TYPES = [...CHECKPOINT_TYPES, 'packer_box_and_carton']

export interface CheckpointView {
  taskType: string; label: string; note?: string
  status: string
  performedByName: string | null
  completedAt: Date | null
  readings: { parameter: string; label: string; unit: string; value: number | null; min: number | null; max: number | null; conformance: string }[]
  outOfSpecCount: number
  overrideNote: string | null      // INTERNAL — never sent to a customer projection
}
export interface BatchView {
  jobId: string; batchCode: string | null; shortId: string | null; product: string
  status: string; mfgDate: Date | null
  checkpoints: CheckpointView[]
  outOfSpecCount: number
  hasOverride: boolean
}
export interface OrderView {
  soCode: string; clientName: string; product: string
  batches: BatchView[]
  outOfSpecBatches: number
  heldBatches: number
}

async function specsFor(orgId: string): Promise<Map<string, LoadedSpec[]>> {
  const rows = await QualitySpec.find({ orgId, active: true, needsReview: false }).lean()
  const by = new Map<string, LoadedSpec[]>()
  for (const r of rows as any[]) {
    const key = `${r.stage}:${r.subjectRef}`
    const list = by.get(key) ?? []
    list.push({ parameter: r.parameter, min: r.min ?? null, max: r.max ?? null, needsReview: false })
    by.set(key, list)
  }
  return by
}

/** Sales orders with their batches and each batch's checkpoint chain. */
export async function orderQuality(orgId: string, since: Date): Promise<OrderView[]> {
  // NOTE: there is no test-data flag to exclude. CLAUDE.md documents ProductionJob.isTest defaulting
  // to true, but the field is not on the schema and nothing filters jobs by it (services/testData.ts
  // is also gone) — a filter here would be a silent no-op, so it isn't pretended.
  const jobs = await ProductionJob.find({
    orgId, createdAt: { $gte: since },
  }).sort({ createdAt: -1 }).lean() as any[]
  if (!jobs.length) return []

  const jobIds = jobs.map(j => j._id)
  const tasks = await Task.find({
    orgId, jobId: { $in: jobIds }, taskType: { $in: BATCH_QC_TYPES },
  }).sort({ sequence: 1 }).lean() as any[]
  const specs = await specsFor(orgId)

  const tasksByJob = new Map<string, any[]>()
  for (const t of tasks) {
    const k = String(t.jobId)
    tasksByJob.set(k, [...(tasksByJob.get(k) ?? []), t])
  }

  const batchFor = (job: any): BatchView => {
    const own = tasksByJob.get(String(job._id)) ?? []
    const checkpoints: CheckpointView[] = []
    for (const def of CHECKPOINTS) {
      let t = own.find(x => x.taskType === def.taskType)
      // Phase 2B: for the finished-goods QC gate, fall back to the folded Pack card when there is no
      // separate qm_qc_gate_2 task (new jobs). In-flight jobs keep qm_qc_gate_2, so this only triggers
      // when the standalone gate is absent — no double-counting.
      if (!t && def.taskType === 'qm_qc_gate_2') t = own.find(x => x.taskType === 'packer_box_and_carton')
      if (!t) continue                                     // graph doesn't contain it (repack/outsourced)
      const cd = (t.completionData ?? {}) as Record<string, unknown>
      const subject = specSubjectForTask(def.taskType, job, cd)
      const summary = subject
        ? evaluateReadings(specs.get(`${subject.stage}:${subject.subjectRef}`) ?? [], cd)
        : { results: [], outOfSpec: [], hasSpecs: false }
      checkpoints.push({
        taskType: def.taskType, label: def.label, note: def.note,
        status: t.status,
        performedByName: t.assignedToName ?? null,
        completedAt: t.completedAt ?? null,
        readings: summary.results.map(r => ({ ...r, conformance: r.conformance })),
        outOfSpecCount: summary.outOfSpec.length,
        overrideNote: String(cd.overrideNote ?? '').trim() || null,
      })
    }
    return {
      jobId: String(job._id), batchCode: job.batchCode ?? null, shortId: job.shortId ?? null,
      product: job.product, status: job.status, mfgDate: job.mfgDate ?? null,
      checkpoints,
      outOfSpecCount: checkpoints.reduce((s, c) => s + c.outOfSpecCount, 0),
      hasOverride: checkpoints.some(c => !!c.overrideNote),
    }
  }

  // Group by sales order. Jobs without a PO number are their own bucket rather than being dropped —
  // an untraceable batch is exactly the kind of thing this page should surface.
  const byOrder = new Map<string, OrderView>()
  for (const job of jobs) {
    // Jobs with no order number still deserve a readable bucket — an ObjectId tells nobody anything.
    const code = String(job.poNumber ?? '').trim()
      || `(no order) ${job.batchCode || job.shortId || job.product || 'batch'}`
    const entry: OrderView = byOrder.get(code) ?? {
      soCode: code, clientName: job.clientName ?? '—', product: job.product, batches: [],
      outOfSpecBatches: 0, heldBatches: 0,
    }
    const b = batchFor(job)
    entry.batches.push(b)
    if (b.outOfSpecCount > 0) entry.outOfSpecBatches++
    if (job.status === 'qc_hold') entry.heldBatches++
    byOrder.set(code, entry)
  }
  return [...byOrder.values()]
}

export interface LotView {
  lotId: string; materialName: string; category: string | null; vendorName: string | null
  receivedAt: Date | null; qtyReceived: number; status: string
  moisture: number | null; foreignMatter: number | null
  inspectedByName: string | null
  awaitingDays: number | null       // set only while awaiting inspection
  photos: number
}

/** Active lots — grain AND intermediate goods — and where each stands on inspection. */
export async function lotInspectionStatus(orgId: string): Promise<LotView[]> {
  const lots = await GrainLot.find({
    orgId, status: { $in: ['quarantined', 'open', 'closed'] },
  }).sort({ receivedAt: -1 }).limit(100).populate('vendorId', 'name').lean() as any[]
  const matIds = [...new Set(lots.map(l => String(l.rawMaterialId)))]
  const mats = await RawMaterial.find({ _id: { $in: matIds } }).select('name category').lean() as any[]
  const nameById = new Map(mats.map(m => [String(m._id), m.name]))
  const catById = new Map(mats.map(m => [String(m._id), m.category]))
  const now = Date.now()

  // Every received lot (grain, additive/intermediate, other) is inspected before release, so all are
  // reported here — not just grain.
  return lots.map(l => ({
      lotId: l.lotId,
      materialName: nameById.get(String(l.rawMaterialId)) ?? '—',
      category: catById.get(String(l.rawMaterialId)) ?? null,
      vendorName: (l.vendorId as any)?.name ?? null,
      receivedAt: l.receivedAt ?? null,
      qtyReceived: l.qtyReceived ?? 0,
      status: l.status,
      moisture: l.qc?.moisture ?? null,
      foreignMatter: l.qc?.foreignMatter ?? null,
      inspectedByName: l.inspectedByName ?? null,
      // An uninspected lot is not on-hand, so a waiting lot is blocked production, not admin debt.
      awaitingDays: l.status === 'quarantined' && l.receivedAt
        ? Math.floor((now - new Date(l.receivedAt).getTime()) / 86_400_000) : null,
      photos: Array.isArray(l.qc?.photos) ? l.qc.photos.length : 0,
    }))
}

export interface TeamRow {
  person: string
  expected: number; completed: number; pending: number; overdue: number
  onTimePct: number | null
  medianStartMins: number | null
}

/**
 * "Is the quality team doing everything expected of them, on time?" — completeness and timeliness.
 * Deliberately not a throughput score: counting completions rewards speed on work where care is the
 * point.
 */
export async function teamPerformance(orgId: string, since: Date): Promise<{ rows: TeamRow[]; total: TeamRow }> {
  const tasks = await Task.find({
    orgId, taskType: { $in: CHECKPOINT_TYPES },
    $or: [{ readyAt: { $gte: since } }, { completedAt: { $gte: since } }, { createdAt: { $gte: since } }],
  }).lean() as any[]

  const byPerson = new Map<string, any[]>()
  for (const t of tasks) {
    const who = t.assignedToName || 'Unassigned'
    byPerson.set(who, [...(byPerson.get(who) ?? []), t])
  }

  const median = (xs: number[]) => {
    if (!xs.length) return null
    const s = [...xs].sort((a, b) => a - b)
    return Math.round(s[Math.floor(s.length / 2)])
  }
  const rowFor = (person: string, list: any[]): TeamRow => {
    const completed = list.filter(t => t.status === 'done')
    const pending = list.filter(t => t.status !== 'done')
    const starts = completed
      .filter(t => t.startedAt && (t.readyAt || t.createdAt))
      .map(t => (new Date(t.startedAt).getTime() - new Date(t.readyAt ?? t.createdAt).getTime()) / 60_000)
      .filter(n => n >= 0)
    const onTime = completed.filter(t =>
      !t.expectedMinutes || !t.startedAt || !t.completedAt ||
      (new Date(t.completedAt).getTime() - new Date(t.startedAt).getTime()) / 60_000 <= t.expectedMinutes)
    return {
      person,
      expected: list.length,
      completed: completed.length,
      pending: pending.length,
      // "Overdue" = still open and older than a day; without per-task SLAs this is the honest proxy.
      overdue: pending.filter(t => Date.now() - new Date(t.readyAt ?? t.createdAt).getTime() > 86_400_000).length,
      onTimePct: completed.length ? Math.round((onTime.length / completed.length) * 100) : null,
      medianStartMins: median(starts),
    }
  }

  const rows = [...byPerson.entries()].map(([p, l]) => rowFor(p, l)).sort((a, b) => b.expected - a.expected)
  return { rows, total: rowFor('All', tasks) }
}

/** Grain parameters by vendor — "is this supplier getting worse", which no current view answers. */
export async function vendorDrift(orgId: string, since: Date) {
  const lots = await GrainLot.find({ orgId, receivedAt: { $gte: since } })
    .populate('vendorId', 'name').lean() as any[]
  interface VendorAcc { vendor: string; readings: Record<string, number[]>; rejected: number; total: number }
  const byVendor = new Map<string, VendorAcc>()
  for (const l of lots) {
    const vendor = (l.vendorId as any)?.name ?? 'Unknown'
    const e: VendorAcc = byVendor.get(vendor) ?? { vendor, readings: {}, rejected: 0, total: 0 }
    e.total++
    if (l.status === 'closed' && l.closedReason === 'qc_reject') e.rejected++
    for (const key of Object.keys(PARAMETERS_BY_KEY)) {
      const v = l.qc?.[key]
      if (typeof v === 'number' && Number.isFinite(v)) (e.readings[key] ??= []).push(v)
    }
    byVendor.set(vendor, e)
  }
  return [...byVendor.values()].map(e => ({
    vendor: e.vendor, lots: e.total, rejected: e.rejected,
    averages: Object.fromEntries(Object.entries(e.readings).map(([k, xs]) => [
      k, Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100,
    ])),
  }))
}

/** Open flags whose type is classified as quality. */
export async function openQualityFlags(orgId: string) {
  const flags = await SystemFlag.find({ orgId, status: { $ne: 'resolved' } })
    .sort({ createdAt: -1 }).limit(50).lean() as any[]
  return flags.filter(f => isQualityFlag(f.type))
}

export async function qualityDashboard(orgId: string, days = 30) {
  const since = new Date(Date.now() - days * 86_400_000)
  const [orders, lots, team, drift, flags] = await Promise.all([
    orderQuality(orgId, since),
    lotInspectionStatus(orgId),
    teamPerformance(orgId, since),
    vendorDrift(orgId, since),
    openQualityFlags(orgId),
  ])
  const allBatches = orders.flatMap(o => o.batches)
  const readings = allBatches.flatMap(b => b.checkpoints.flatMap(c => c.readings))
  const judged = readings.filter(r => r.conformance !== 'no_spec')
  return {
    windowDays: days,
    orders,
    lots,
    team,
    drift,
    flags,
    summary: {
      batches: allBatches.length,
      batchesOutOfSpec: allBatches.filter(b => b.outOfSpecCount > 0).length,
      overrides: allBatches.filter(b => b.hasOverride).length,
      awaitingInspection: lots.filter(l => l.awaitingDays !== null).length,
      conformancePct: judged.length
        ? Math.round((judged.filter(r => r.conformance === 'in').length / judged.length) * 100) : null,
    },
  }
}
