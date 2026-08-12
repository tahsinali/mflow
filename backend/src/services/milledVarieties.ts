import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'

// Repack/outsourced jobs never mill anything — their input stock lives in the raw-material ledger
// (RawMaterialLedger), not the derived flour pool. A variety is "non-milled" (must be kept OUT of the
// flour pool) when it has at least one repack/outsourced job, NO in-house job, and NO sub-lot (real
// milled produce). A variety that is both repacked AND milled in-house, or that has any sub-lot,
// legitimately belongs in the pool and is NOT excluded.
export const NON_MILLED_MODES = ['repack', 'outsourced']

export function computeNonMilledSet(
  jobs: { grainVariety?: string | null; productionMode?: string | null }[],
  sublotVarieties: Iterable<string>,
): Set<string> {
  const inHouse = new Set<string>()
  const nonMilled = new Set<string>()
  for (const j of jobs) {
    if (!j.grainVariety) continue
    if (NON_MILLED_MODES.includes(j.productionMode ?? '')) nonMilled.add(j.grainVariety)
    else inHouse.add(j.grainVariety)   // any non-repack/outsourced mode (incl. null/legacy) counts as milled
  }
  const milled = new Set<string>(inHouse)
  for (const v of sublotVarieties) if (v) milled.add(v)
  const out = new Set<string>()
  for (const v of nonMilled) if (!milled.has(v)) out.add(v)
  return out
}

export async function nonMilledVarietySet(orgId: string): Promise<Set<string>> {
  const [jobs, subs] = await Promise.all([
    ProductionJob.find({ orgId }).select('grainVariety productionMode').lean(),
    SubLot.find({ orgId, reversedAt: { $exists: false } }).select('variety').lean(),
  ])
  return computeNonMilledSet(
    jobs as { grainVariety?: string | null; productionMode?: string | null }[],
    (subs as { variety?: string }[]).map(s => s.variety).filter((v): v is string => !!v),
  )
}
