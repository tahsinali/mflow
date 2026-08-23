import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import MillRun from '../models/MillRun'
import SubLot from '../models/SubLot'
import SubLotLedger from '../models/SubLotLedger'
import Challan from '../models/Challan'
import MaterialLedger from '../models/MaterialLedger'
import RawMaterialLedger from '../models/RawMaterialLedger'
import GrainLot from '../models/GrainLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import SystemFlag from '../models/SystemFlag'
import { millEnvironmentForJob, type MillEnvironment } from './complianceContext'
import { incidentsForJob, type IncidentContext } from './incidentContext'
import { labCoverageForBatch, type LabCoverage } from './externalLabTests'
import StockFlag from '../models/StockFlag'
import Organization from '../models/Organization'
import { shortNameMap } from './clientShortNames'

// Pure assembly of a batch's full traceability chain — no Express/res, so it's
// reusable by both the JSON route and the PDF renderer (single source of truth).
// v1: read-only projection over what's already linked by jobId. Grain is stubbed
// (only grainVariety is stored, not a physical intake lot) until grain inwarding lands.

export interface TraceCompany {
  legalName?: string; gstin?: string; logoData?: string
}
export interface TraceGrainLot {
  lotId: string; kg: number; supplierBatchRef: string | null; vendorName: string | null; receivedAt: Date | null
  // HACCP incoming-goods inspection recorded on the physical lot before it was released for use.
  inspection: {
    moisture: number | null; foreignMatter: number | null; result: string | null
    inspectedByName: string | null; inspectedAt: Date | null
    photos: { url: string; tag: string }[]   // tagged evidence, embedded into the trace PDF
  } | null
}
export interface TraceWhiteLabelSource {
  batchCode: string | null; vendorName: string | null; receivedAt: Date | null; units: number
}
// Cross-job flour draw, aggregated to job granularity (the HACCP unit: "this batch's flour
// came from job SH-24"), not one anonymous row per sub-lot. Carries the counterparty job's
// human identity so the trace can label it and deep-link to that job's own trace.
export interface TraceFlourJobDraw {
  jobId: string
  shortId: string | null
  batchCode: string | null
  product: string | null
  clientName: string | null
  variety: string
  kg: number
  reason: string   // fill_consumption | blend_intermediate
}
export interface TraceResult {
  company: TraceCompany
  job: any
  grain: { variety: string | null; lotTracked: boolean; lots: TraceGrainLot[] }
  whiteLabelSource: TraceWhiteLabelSource[]
  timeline: any[]
  millRuns: any[]
  subLots: any[]
  materialUsage: any[]
  flags: { system: any[]; stockVariety: any[] }
  dispatch: any | null
  /** Backward genealogy: producing jobs whose sub-lots this batch's fill/blend drew from. */
  flourDrawnFrom: TraceFlourJobDraw[]
  /** Forward genealogy: consuming jobs that drew this batch's produced sub-lots. */
  flourDrawnBy: TraceFlourJobDraw[]
  /** State of the mill during production — compliance activity overlapping the job's task window. */
  millEnvironment: MillEnvironment
  /** Unplanned facility incidents overlapping (or just before) the job's production window. */
  incidents: IncidentContext
  /** Independent lab report(s) covering this batch's product at the time it was produced. */
  externalLab: LabCoverage
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export interface TraceCandidate {
  jobId: string
  shortId: string | null
  batchCode: string | null
  product: string | null
  clientName: string | null
  poNumber: string | null
  status: string
  createdAt: Date | null
}

// Resolve a typed/clicked code to the set of jobs it could mean. A short code (e.g. "SH-2") wraps
// 1..99 and repeats over time, so it can name SEVERAL jobs — the search box uses this to disambiguate
// before tracing, rather than silently tracing whichever job is newest. A 24-hex jobId or a unique
// batch code returns a single candidate; a bare shortId may return many (newest first).
export async function listTraceCandidates(orgId: string, code: string): Promise<TraceCandidate[]> {
  const trimmed = (code ?? '').trim()
  if (!trimmed) return []
  const project = 'shortId batchCode product clientName poNumber status createdAt'
  const toMeta = (j: any): TraceCandidate => ({
    jobId: String(j._id), shortId: j.shortId ?? null, batchCode: j.batchCode ?? null,
    product: j.product ?? null, clientName: j.clientName ?? null, poNumber: j.poNumber ?? null,
    status: j.status, createdAt: j.createdAt ?? null,
  })
  if (/^[a-f0-9]{24}$/i.test(trimmed)) {
    const j = await ProductionJob.findOne({ orgId, _id: trimmed }).select(project).lean() as any
    return j ? [toMeta(j)] : []
  }
  const rx = new RegExp(`^${escapeRegex(trimmed)}$`, 'i')
  const jobs = await ProductionJob.find({
    orgId, $or: [{ batchCode: rx }, { shortId: rx }, { poNumber: rx }, { 'sourceAllocations.poNumber': rx }],
  }).select(project).sort({ createdAt: -1 }).lean() as any[]
  return jobs.map(toMeta)
}

export async function assembleTrace(orgId: string, code: string): Promise<TraceResult | null> {
  const trimmed = (code ?? '').trim()
  if (!trimmed) return null

  // A 24-hex code is a precise jobId — used by the cross-job flour genealogy deep-links, where a
  // shortId would be ambiguous (short codes wrap 1..99 and repeat over time, so "SH-4" can name
  // several jobs). Resolve it directly, org-scoped so it can't reach across orgs.
  let job: any = /^[a-f0-9]{24}$/i.test(trimmed)
    ? await ProductionJob.findOne({ orgId, _id: trimmed }).lean()
    : null
  if (!job) {
    // Look up by batch code, short ID, or PO number (primary or a member PO of an aggregated run).
    // A PO can spawn several batches — resolve to the most recent so a bare PO still traces something.
    const rx = new RegExp(`^${escapeRegex(trimmed)}$`, 'i')
    job = await ProductionJob.findOne({
      orgId, $or: [{ batchCode: rx }, { shortId: rx }, { poNumber: rx }, { 'sourceAllocations.poNumber': rx }],
    }).sort({ createdAt: -1 }).lean()
  }
  if (!job) return null
  const jobId = job._id
  if (job.clientGstin) job.clientShortName = (await shortNameMap(orgId)).get(job.clientGstin) ?? null

  const [tasks, millRuns, subLots, challan, ledger, rawConsumption, fgDispatchedRows, systemFlags, org, drawnFromRows, drawnByRows] = await Promise.all([
    Task.find({ orgId, jobId }).sort({ sequence: 1 }).lean(),
    MillRun.find({ orgId, jobId }).sort({ createdAt: 1 }).lean(),
    SubLot.find({ orgId, jobId }).sort({ index: 1 }).lean(),
    // Forward leg: a Challan is a shipment with many job lines; find the one carrying this job.
    Challan.find({ orgId, 'lines.jobId': jobId }).sort({ dispatchedAt: -1, createdAt: -1 }).lean() as any,
    MaterialLedger.find({ orgId, jobId }).populate('materialId', 'name category size unit').sort({ createdAt: 1 }).lean(),
    // Backward grain leg: the raw-grain lots this job's milling deducted (consumption rows carry jobId + lotId).
    RawMaterialLedger.find({ orgId, jobId, reason: 'consumption' }).lean() as any,
    // Backward white-label leg: FG ledger dispatch rows keyed to this job → white-label lots.
    FinishedGoodsLedger.find({ orgId, jobId, reason: 'dispatched' }).lean() as any,
    // payload.jobId is stored as a string by some emitters, ObjectId by others — match both.
    SystemFlag.find({ orgId, $or: [{ 'payload.jobId': jobId }, { 'payload.jobId': String(jobId) }] }).sort({ createdAt: 1 }).lean(),
    Organization.findOne({ slug: orgId }).lean() as any,
    // Cross-job flour draw, backward leg: SubLots this job consumed from other jobs' output.
    SubLotLedger.find({ orgId, consumingJobId: jobId }).sort({ createdAt: 1 }).lean(),
    // Cross-job flour draw, forward leg: SubLots this job produced that other jobs drew.
    SubLotLedger.find({ orgId, producingJobId: jobId }).sort({ createdAt: 1 }).lean(),
  ])

  // Group consumption by physical lot (kg = −Σdelta) and join GrainLot for the receipt provenance.
  const consumedByLot = new Map<string, number>()
  for (const r of rawConsumption as any[]) consumedByLot.set(r.lotId, (consumedByLot.get(r.lotId) ?? 0) - (Number(r.delta) || 0))
  const lotIds = [...consumedByLot.keys()]
  const grainLotDocs = lotIds.length
    ? await GrainLot.find({ orgId, lotId: { $in: lotIds } }).populate('vendorId', 'name').lean() as any[]
    : []
  const lotMeta = new Map(grainLotDocs.map(l => [l.lotId as string, l]))
  const grainLots: TraceGrainLot[] = [...consumedByLot.entries()].map(([lotId, kg]) => {
    const m = lotMeta.get(lotId)
    const qc = (m?.qc as any) ?? null
    return {
      lotId, kg: Math.round(kg * 100) / 100,
      supplierBatchRef: m?.supplierBatchRef ?? null,
      vendorName: (m?.vendorId as any)?.name ?? null,
      receivedAt: m?.receivedAt ?? null,
      inspection: m ? {
        moisture: qc?.moisture ?? null,
        foreignMatter: qc?.foreignMatter ?? null,
        result: qc?.result ?? null,
        inspectedByName: m.inspectedByName ?? null,
        inspectedAt: m.inspectedAt ?? null,
        photos: Array.isArray(qc?.photos)
          ? (qc.photos as any[]).map(p => ({ url: String(p?.url ?? ''), tag: String(p?.tag ?? 'other') })).filter(p => p.url)
          : [],
      } : null,
    }
  })

  // White-label source lots: group dispatched FG ledger rows by lotId (units = Σ -delta),
  // then load the FinishedGoodsLot docs (filter source:'white_label') with vendor name.
  const wlUnitsByLot = new Map<string, number>()
  for (const r of fgDispatchedRows as any[]) {
    const key = String(r.lotId)
    wlUnitsByLot.set(key, (wlUnitsByLot.get(key) ?? 0) - (Number(r.delta) || 0))
  }
  const wlLotIds = [...wlUnitsByLot.keys()]
  const wlLotDocs = wlLotIds.length
    ? await FinishedGoodsLot.find({ orgId, _id: { $in: wlLotIds }, source: 'white_label' })
        .populate('vendorId', 'name').lean() as any[]
    : []
  const whiteLabelSource: TraceWhiteLabelSource[] = wlLotDocs.map(l => ({
    batchCode: l.batchCode ?? null,
    vendorName: (l.vendorId as any)?.name ?? null,
    receivedAt: l.receivedAt ?? null,
    units: Math.round((wlUnitsByLot.get(String(l._id)) ?? 0) * 100) / 100,
  }))

  // Variety-level stock flags (imprecise — StockFlag is keyed by grainVariety, not jobId).
  const stockVariety = job.grainVariety
    ? await StockFlag.find({ orgId, grainVariety: job.grainVariety }).sort({ createdAt: -1 }).lean()
    : []

  // Flatten the matching challan + this job's line into one forward-leg view.
  const ch = (challan as any[])[0]
  const line = ch ? (ch.lines ?? []).find((l: any) => String(l.jobId) === String(jobId)) : null
  const dispatch = ch ? {
    challanNo: ch.challanNo, invoiceNo: ch.invoiceNo, status: ch.status,
    dispatchedAt: ch.dispatchedAt, dispatchedBy: ch.dispatchedBy,
    driverName: ch.driverName, driverPhone: ch.driverPhone, truckPlate: ch.truckPlate,
    insuranceNo: ch.insuranceNo, receiverPhone: ch.receiverPhone,
    units: line?.dispatchedUnits, cartons: line?.dispatchedCartons, weightKg: line?.dispatchedWeightKg,
  } : null

  // Mill environment during production. Depends only on the job's own task timestamps, so it is
  // independent of everything above and safe to fetch here.
  const millEnvironment = await millEnvironmentForJob(orgId, String(jobId))
  // Reactive facility incidents around the production window — same time-only matching as above.
  const incidents = await incidentsForJob(orgId, String(jobId))
  // Coverage is judged at the moment the batch was produced, so an old batch keeps the certificate
  // that was current when it was made rather than silently losing it as the report ages.
  const externalLab = await labCoverageForBatch(
    orgId, job.grainVariety, job.mfgDate ?? millEnvironment.window?.to ?? null)

  // Resolve the counterparty jobs (producing side of drawnFrom, consuming side of drawnBy) to human
  // identity so the trace reads at job granularity and deep-links to each job's own trace.
  const drawJobIds = [...new Set([
    ...(drawnFromRows as any[]).map(r => String(r.producingJobId)),
    ...(drawnByRows as any[]).map(r => String(r.consumingJobId)),
  ])].filter(id => id && id !== String(jobId))
  const drawJobs = drawJobIds.length
    ? await ProductionJob.find({ orgId, _id: { $in: drawJobIds } }).select('shortId batchCode product clientName').lean() as any[]
    : []
  const drawJobMeta = new Map(drawJobs.map(j => [String(j._id), j]))

  // Collapse the per-sub-lot ledger rows into one line per (counterparty job, variety), summing kg.
  // Self-hops (a job that both produced and consumed the same flour) aren't cross-job genealogy — skip.
  const aggregateDraw = (rows: any[], sideKey: 'producingJobId' | 'consumingJobId'): TraceFlourJobDraw[] => {
    const byKey = new Map<string, TraceFlourJobDraw>()
    for (const r of rows) {
      const cpId = String(r[sideKey])
      if (cpId === String(jobId)) continue
      const key = `${cpId}|${r.variety}|${r.reason}`
      const cur = byKey.get(key)
      if (cur) { cur.kg = Math.round((cur.kg + (Number(r.kg) || 0)) * 100) / 100; continue }
      const meta = drawJobMeta.get(cpId)
      byKey.set(key, {
        jobId: cpId,
        shortId: meta?.shortId ?? null, batchCode: meta?.batchCode ?? null,
        product: meta?.product ?? null, clientName: meta?.clientName ?? null,
        variety: r.variety, kg: Math.round((Number(r.kg) || 0) * 100) / 100, reason: r.reason,
      })
    }
    return [...byKey.values()]
  }

  const company = org?.company ?? {}
  return {
    company: { legalName: company.legalName ?? org?.name, gstin: company.gstin, logoData: company.logo?.data },
    job,
    grain: { variety: job.grainVariety ?? null, lotTracked: grainLots.length > 0, lots: grainLots },
    whiteLabelSource,
    timeline: tasks,
    millRuns,
    subLots,
    materialUsage: ledger,
    flags: { system: systemFlags, stockVariety },
    dispatch,
    flourDrawnFrom: aggregateDraw(drawnFromRows as any[], 'producingJobId'),
    flourDrawnBy: aggregateDraw(drawnByRows as any[], 'consumingJobId'),
    millEnvironment,
    incidents,
    externalLab,
  }
}
