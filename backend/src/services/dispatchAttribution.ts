import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'

// Which challan statuses count as "shipped" for attribution/reconciliation.
export const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy'] as const

export interface AttributedLine {
  challanId: string
  dispatchedAt: number | null
  gstMode: 'intra' | 'inter'
  clientSku: string
  batchCode?: string | null
  dispatchedUnits: number
  unitSellPrice: number
  gstRate: number
}

// The single source of truth for "which dispatched lines belong to PO `poNumber`". A line belongs when
// EITHER its challan is single-PO-tagged to this PO (the modern per-PO-challan flow — covers merged-run
// jobs, since the split already happened at challan level), OR the line's job is a SINGLE-PO job for this
// PO (recovers legacy multi-PO / untagged challans by reading the per-line jobId → job.poNumber link).
//
// Why single-PO jobs only for the jobId path: a merged-run job's `poNumber` is a concatenated label
// (e.g. "PO-A + PO-B") and its per-PO split lives in sourceAllocations — a single challan LINE doesn't
// say how many of its units are for which member PO. So a merged-job line on a multi-PO challan is
// deliberately NOT attributed here (it would double-count across members); the modern flow ships those
// on single-PO challans, which the first rule handles. This mirrors the old "single-PO challan only"
// guard's intent (never credit one PO with another's units) while recovering everything that IS
// unambiguous.
export async function attributedDispatchLines(orgId: string, poNumber: string): Promise<AttributedLine[]> {
  // Jobs whose SOLE po is this one (exact match — a merged job's concatenated poNumber won't match).
  const singlePoJobs = await ProductionJob.find({ orgId, poNumber }).select('_id').lean()
  const singlePoJobIds = singlePoJobs.map(j => j._id)
  const singlePoJobIdSet = new Set(singlePoJobIds.map(j => String(j)))

  // Challans that either name this PO OR carry one of its single-PO jobs (the latter reaches legacy
  // untagged/multi-PO challans that `poNumbers: poNumber` alone would miss).
  const challans = await Challan.find({
    orgId,
    status: { $in: DISPATCHED_STATUSES },
    $or: [{ poNumbers: poNumber }, { 'lines.jobId': { $in: singlePoJobIds } }],
  }).lean()

  const out: AttributedLine[] = []
  for (const c of challans as any[]) {
    const pos = (c.poNumbers as string[] | undefined) ?? []
    const singlePoTagged = pos.length === 1 && pos[0] === poNumber
    for (const l of (c.lines as any[]) ?? []) {
      if (!(singlePoTagged || singlePoJobIdSet.has(String(l.jobId)))) continue
      out.push({
        challanId: String(c._id),
        dispatchedAt: c.dispatchedAt ? new Date(c.dispatchedAt).getTime() : null,
        gstMode: (c.gstMode as 'intra' | 'inter') ?? 'inter',
        clientSku: l.clientSku,
        batchCode: l.batchCode ?? undefined,
        dispatchedUnits: Number(l.dispatchedUnits) || 0,
        unitSellPrice: Number(l.unitSellPrice) || 0,
        gstRate: Number(l.gstRate) || 0,
      })
    }
  }
  return out
}

// The distinct SKUs actually dispatched for a PO — the set a GRN's line SKUs must intersect to plausibly
// belong to this PO. Used by the SKU-overlap guard (item 4) to catch a GRN filed against the wrong PO or
// carrying a mis-parsed SKU (e.g. Firstclub's GRN for PO-134688 cited a Sharbati SKU that PO never shipped).
export async function poDispatchedSkus(orgId: string, poNumber: string): Promise<Set<string>> {
  const lines = await attributedDispatchLines(orgId, poNumber)
  return new Set(lines.map(l => l.clientSku))
}

// Do any of `grnSkus` appear in the PO's dispatched SKUs? Returns the SKUs that DON'T (for messaging) and
// an `anyMatch` flag. When the PO has no dispatched SKUs at all (nothing to compare), `anyMatch` is true
// so the guard never blocks on missing dispatch data — the guard fires only on a genuine mismatch.
export function grnSkuOverlap(grnSkus: string[], poSkus: Set<string>): { anyMatch: boolean; unmatched: string[] } {
  if (poSkus.size === 0) return { anyMatch: true, unmatched: [] }
  const unmatched = [...new Set(grnSkus.filter(s => !poSkus.has(s)))]
  return { anyMatch: grnSkus.some(s => poSkus.has(s)), unmatched }
}
