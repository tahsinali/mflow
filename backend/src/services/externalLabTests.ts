import ExternalLabTest from '../models/ExternalLabTest'

// Coverage: which independent lab report vouches for a given batch.
//
// A batch is covered when its PRODUCT is on a report's list and the batch was produced inside that
// report's validity window — regardless of which grain lot the batch was milled from. The lot link on
// the report is internal bookkeeping about what was sampled; coverage is product-level and periodic.

export const VALIDITY_MONTHS = 3
/** Shown to CUSTOMERS on the trace page and PDF when no current report covers a batch. */
export const LAPSED_CONTACT = 'team@millstory.in'

export const validUntilFrom = (testedAt: Date): Date => {
  const d = new Date(testedAt)
  d.setMonth(d.getMonth() + VALIDITY_MONTHS)
  return d
}

export interface LabTestRef {
  id: string
  lab: string
  certificateNo: string
  testedAt: Date
  validUntil: Date
  files: { url: string; name: string }[]
  fileUrl: string    // = files[0].url — kept for readers that only want the primary document
  fileName: string
}

export interface LabCoverage {
  /** Reports valid for this batch's product at the time it was produced. */
  covering: LabTestRef[]
  /**
   * Set only when nothing covers the batch: the most recent report for the product, however old, so
   * the report can say "last external test on X — past MillStory's standard" rather than going silent.
   */
  lapsed: LabTestRef | null
  daysSinceLapsed: number | null
  contactEmail: string
}

const toRef = (d: any): LabTestRef => {
  // Prefer the multi-file list; fall back to the legacy single fileUrl for rows written before it.
  const files: { url: string; name: string }[] = Array.isArray(d.files) && d.files.length
    ? d.files.map((f: any) => ({ url: String(f?.url ?? ''), name: String(f?.name ?? '') })).filter((f: any) => f.url)
    : d.fileUrl ? [{ url: String(d.fileUrl), name: String(d.fileName ?? '') }] : []
  return {
    id: String(d._id),
    lab: d.lab,
    certificateNo: d.certificateNo ?? '',
    testedAt: d.testedAt,
    validUntil: d.validUntil,
    files,
    fileUrl: files[0]?.url ?? d.fileUrl ?? '',
    fileName: files[0]?.name ?? d.fileName ?? '',
  }
}

/**
 * @param producedAt when the batch was made — the moment coverage is judged at. A report that has
 *        since expired still covers a batch produced while it was valid; that is the point of a
 *        dated certificate and stops old batches silently losing their coverage over time.
 */
export async function labCoverageForBatch(
  orgId: string, productKey: string | null | undefined, producedAt: Date | null,
): Promise<LabCoverage> {
  const empty: LabCoverage = { covering: [], lapsed: null, daysSinceLapsed: null, contactEmail: LAPSED_CONTACT }
  const key = String(productKey ?? '').trim()
  if (!key) return empty

  const at = producedAt ?? new Date()
  const covering = await ExternalLabTest.find({
    orgId, appliesToProducts: key, testedAt: { $lte: at }, validUntil: { $gte: at },
  }).sort({ testedAt: -1 }).lean()

  if (covering.length) {
    return { ...empty, covering: (covering as any[]).map(toRef) }
  }

  const last = await ExternalLabTest.findOne({ orgId, appliesToProducts: key })
    .sort({ testedAt: -1 }).lean() as any
  if (!last) return empty
  return {
    covering: [],
    lapsed: toRef(last),
    daysSinceLapsed: Math.max(0, Math.floor((at.getTime() - new Date(last.validUntil).getTime()) / 86_400_000)),
    contactEmail: LAPSED_CONTACT,
  }
}

/** Products whose most recent report has expired — drives the reminder sweep. */
export async function lapsedProducts(orgId: string): Promise<{ productKey: string; lastTestedAt: Date; validUntil: Date }[]> {
  const now = new Date()
  const rows = await ExternalLabTest.find({ orgId }).sort({ testedAt: -1 }).lean() as any[]
  const latestByProduct = new Map<string, any>()
  for (const r of rows) {
    for (const p of r.appliesToProducts ?? []) {
      if (!latestByProduct.has(p)) latestByProduct.set(p, r)   // rows are newest-first
    }
  }
  return [...latestByProduct.entries()]
    .filter(([, r]) => new Date(r.validUntil).getTime() < now.getTime())
    .map(([productKey, r]) => ({ productKey, lastTestedAt: r.testedAt, validUntil: r.validUntil }))
}
