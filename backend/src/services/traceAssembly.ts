import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import MillRun from '../models/MillRun'
import SubLot from '../models/SubLot'
import Dispatch from '../models/Dispatch'
import MaterialLedger from '../models/MaterialLedger'
import SystemFlag from '../models/SystemFlag'
import StockFlag from '../models/StockFlag'
import Organization from '../models/Organization'

// Pure assembly of a batch's full traceability chain — no Express/res, so it's
// reusable by both the JSON route and the PDF renderer (single source of truth).
// v1: read-only projection over what's already linked by jobId. Grain is stubbed
// (only grainVariety is stored, not a physical intake lot) until grain inwarding lands.

export interface TraceCompany {
  legalName?: string; gstin?: string; logoData?: string
}
export interface TraceResult {
  company: TraceCompany
  job: any
  grain: { variety: string | null; lotTracked: false }
  timeline: any[]
  millRuns: any[]
  subLots: any[]
  materialUsage: any[]
  flags: { system: any[]; stockVariety: any[] }
  dispatch: any | null
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export async function assembleTrace(orgId: string, code: string): Promise<TraceResult | null> {
  const trimmed = (code ?? '').trim()
  if (!trimmed) return null
  const rx = new RegExp(`^${escapeRegex(trimmed)}$`, 'i')

  const job = await ProductionJob.findOne({
    orgId, $or: [{ batchCode: rx }, { shortId: rx }],
  }).lean() as any
  if (!job) return null
  const jobId = job._id

  const [tasks, millRuns, subLots, dispatch, ledger, systemFlags, org] = await Promise.all([
    Task.find({ orgId, jobId }).sort({ sequence: 1 }).lean(),
    MillRun.find({ orgId, jobId }).sort({ createdAt: 1 }).lean(),
    SubLot.find({ orgId, jobId }).sort({ index: 1 }).lean(),
    Dispatch.findOne({ orgId, jobId }).lean(),
    MaterialLedger.find({ orgId, jobId }).populate('materialId', 'name category size unit').sort({ createdAt: 1 }).lean(),
    // payload.jobId is stored as a string by some emitters, ObjectId by others — match both.
    SystemFlag.find({ orgId, $or: [{ 'payload.jobId': jobId }, { 'payload.jobId': String(jobId) }] }).sort({ createdAt: 1 }).lean(),
    Organization.findOne({ slug: orgId }).lean() as any,
  ])

  // Variety-level stock flags (imprecise — StockFlag is keyed by grainVariety, not jobId).
  const stockVariety = job.grainVariety
    ? await StockFlag.find({ orgId, grainVariety: job.grainVariety }).sort({ createdAt: -1 }).lean()
    : []

  const company = org?.company ?? {}
  return {
    company: { legalName: company.legalName ?? org?.name, gstin: company.gstin, logoData: company.logo?.data },
    job,
    grain: { variety: job.grainVariety ?? null, lotTracked: false },
    timeline: tasks,
    millRuns,
    subLots,
    materialUsage: ledger,
    flags: { system: systemFlags, stockVariety },
    dispatch: dispatch ?? null,
  }
}
