import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import type { OutcomeSection } from './dailyReview'
import { startOfIstDay } from './fgValueReport'
import { buildOutcome7d, type EnrichedLine } from './deliveryOutcome'
import { skuName } from './productionProgress'

const DAY_MS = 24 * 60 * 60 * 1000

export async function computeOutcome7d(orgId: string, now: Date): Promise<OutcomeSection> {
  const to = new Date(startOfIstDay(now).getTime() + DAY_MS)          // end of today IST
  const from = new Date(startOfIstDay(now).getTime() - 6 * DAY_MS)    // start of 6 days ago IST
  const pos = await PoDraft.find({
    orgId, status: { $in: ['created', 'completed', 'expired'] },
    dispatchTargetDate: { $gte: from, $lt: to },
  }).lean()

  // collect all line jobIds, load their dispatch movements
  const jobIds = pos.flatMap((po: any) => (po.lines ?? []).map((l: any) => l.jobId).filter(Boolean))
  const challans = await Challan.find({ orgId, status: 'dispatched', 'lines.jobId': { $in: jobIds } })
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
      const moves = l.jobId ? (movesByJob.get(String(l.jobId)) ?? []) : []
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
