import Task from '../models/Task'
import Challan from '../models/Challan'
import type { ThroughputTile } from './dailyReview'

const H = 3600 * 1000
const STAGES: { stage: ThroughputTile['stage']; taskType: string; unit: 'kg' | 'units' }[] = [
  { stage: 'milled', taskType: 'miller_milling', unit: 'kg' },
  { stage: 'sieved', taskType: 'siever_sieve_run', unit: 'kg' },
  { stage: 'batch_coded', taskType: 'packer_code_all_pouches', unit: 'units' },
  { stage: 'packed', taskType: 'packer_box_and_carton', unit: 'units' },
]

function deltaPct(cur: number, prev: number): number | null {
  if (prev === 0) return null
  return Math.round(((cur - prev) / prev) * 100)
}

export async function computeThroughput24h(orgId: string, now: Date): Promise<ThroughputTile[]> {
  const curFrom = new Date(now.getTime() - 24 * H)
  const prevFrom = new Date(now.getTime() - 48 * H)
  const tiles: ThroughputTile[] = []

  for (const s of STAGES) {
    const tasks = await Task.find({ orgId, taskType: s.taskType, status: 'done', completedAt: { $gte: prevFrom, $lt: now } })
      .select('volume completedAt').lean()
    let cur = 0, prev = 0, count = 0
    for (const t of tasks) {
      const v = (t as any).volume ?? 0
      if ((t as any).completedAt >= curFrom) { cur += v; count += 1 }
      else prev += v
    }
    tiles.push({ stage: s.stage, value: cur, unit: s.unit, count, countLabel: `${count} runs`, deltaPct: deltaPct(cur, prev) })
  }

  // dispatched from challans
  const challans = await Challan.find({ orgId, status: 'dispatched', dispatchedAt: { $gte: prevFrom, $lt: now } })
    .select('dispatchedAt lines').lean()
  let dCur = 0, dPrev = 0, dCount = 0
  for (const ch of challans) {
    const units = ((ch as any).lines ?? []).reduce((s: number, l: any) => s + (l.dispatchedUnits ?? 0), 0)
    if ((ch as any).dispatchedAt >= curFrom) { dCur += units; dCount += 1 }
    else dPrev += units
  }
  tiles.push({ stage: 'dispatched', value: dCur, unit: 'units', count: dCount, countLabel: `${dCount} shipments`, deltaPct: deltaPct(dCur, dPrev) })

  return tiles
}
