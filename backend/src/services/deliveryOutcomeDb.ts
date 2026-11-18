import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import type { OutcomeSection } from './dailyReview'
import { startOfIstDay } from './fgValueReport'
import { buildOutcome7d, type EnrichedLine } from './deliveryOutcome'
import { skuName } from './productionProgress'
import { buildChildrenIndex, subtreeIds } from './productionProgressDb'

const DAY_MS = 24 * 60 * 60 * 1000

export async function computeOutcome7d(orgId: string, now: Date): Promise<OutcomeSection> {
  const to = new Date(startOfIstDay(now).getTime() + DAY_MS)          // end of today IST
  const from = new Date(startOfIstDay(now).getTime() - 6 * DAY_MS)    // start of 6 days ago IST
  const pos = await PoDraft.find({
    orgId, status: { $in: ['created', 'completed', 'expired'] },
    dispatchTargetDate: { $gte: from, $lt: to },
  }).lean().then(r => withoutVoid(orgId, r))

  // Collect line jobIds AND makeup children (createdJobIds): a short line's shortfall is re-produced
  // and DISPATCHED by child jobs whose challan lines carry the child jobId, so counting only the line
  // job undercounts what actually shipped — the line reads late/short even after makeup fulfilled it.
  const allJobIds = [...new Set(pos.flatMap((po: any) => [
    ...(po.lines ?? []).map((l: any) => l.jobId),
    ...(po.createdJobIds ?? []),
  ]).filter(Boolean).map(String))]
  const jobDocs = await ProductionJob.find({ _id: { $in: allJobIds } }).select('parentJobId').lean()
  const childrenByParent = buildChildrenIndex(jobDocs as any)
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, 'lines.jobId': { $in: allJobIds } })
    .select('dispatchedAt lines').lean()
  // per jobId → list of { at, units }
  const movesByJob = new Map<string, { at: Date; units: number }[]>()
  for (const ch of challans as any[]) {
    for (const l of ch.lines ?? []) {
      if (!l.jobId) continue
      const k = String(l.jobId)
      const arr = movesByJob.get(k) ?? []
      arr.push({ at: ch.dispatchedAt, units: l.dispatchedUnits ?? 0 })
      movesByJob.set(k, arr)
    }
  }

  const lines: EnrichedLine[] = []
  for (const po of pos as any[]) {
    const due: Date = po.dispatchTargetDate
    const dueEnd = new Date(startOfIstDay(due).getTime() + DAY_MS)
    for (const l of po.lines ?? []) {
      // roll dispatch movements across the line job + its whole makeup subtree
      const moves = l.jobId
        ? subtreeIds(String(l.jobId), childrenByParent).flatMap((id) => movesByJob.get(id) ?? [])
        : []
      const byDue = moves.filter((m) => m.at && m.at < dueEnd).reduce((s, m) => s + m.units, 0)
      const final = moves.reduce((s, m) => s + m.units, 0)
      lines.push({
        customer: po.clientName ?? '',
        product: skuName(l.productLabel, l.clientSku, Number(l.packSizeGrams ?? 0)),
        dueDate: due,
        qty: Number(l.qty ?? 0),
        packSizeGrams: Number(l.packSizeGrams ?? 0),
        dispatchedByDue: byDue,
        finalDispatched: final,
        poExpired: po.status === 'expired',
      })
    }
  }

  return buildOutcome7d(lines, now)
}
