import MillRun from '../models/MillRun'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'

// Observed productivity = ACTUAL logged output per hour, straight from the event stream (mill hopper
// loads, sub-lots, pack tallies, dispatched challans) by event time — NEVER task target `volume`, and
// NEVER gated on task completion. Every logged entry counts the instant it lands, so a worker logging
// every 15 min moves these numbers every 15 min, exactly like stock does.

export type ProdStage = 'milled' | 'sieved' | 'batch_coded' | 'labeled' | 'packed' | 'dispatched'
export interface WorkerRate { name: string; actual: number; perHour: number }
export interface StageProductivity {
  stage: ProdStage
  unit: 'kg' | 'units'
  actual: number
  perHour: number
  workers: WorkerRate[] // named breakdown where the event carries attribution (pack stages); else []
}
export interface ProductivityReport { from: string; to: string; hours: number; stages: StageProductivity[] }

const PACK_STAGES: { stage: ProdStage; taskType: string }[] = [
  { stage: 'batch_coded', taskType: 'packer_code_all_pouches' },
  { stage: 'labeled', taskType: 'packer_apply_labels' },
  { stage: 'packed', taskType: 'packer_box_and_carton' },
]

export async function computeProductivity(orgId: string, from: Date, to: Date): Promise<ProductivityReport> {
  const hours = Math.max((to.getTime() - from.getTime()) / 3_600_000, 1 / 60) // floor at 1 min to avoid /0
  const rate = (n: number) => Math.round((n / hours) * 10) / 10
  const inWin = (d?: Date | null) => !!d && d >= from && d < to
  const stages: StageProductivity[] = []

  // milled — kg of grain through the mill, by hopper-load time (no per-load worker attribution)
  {
    const runs = await MillRun.find({ orgId, 'hopperLoads.at': { $gte: from, $lt: to } }).select('hopperLoads').lean()
    let kg = 0
    for (const r of runs) for (const l of (((r as any).hopperLoads ?? []) as Array<{ kg?: number; at?: Date }>)) {
      if (inWin(l.at ? new Date(l.at) : null)) kg += Number(l.kg) || 0
    }
    stages.push({ stage: 'milled', unit: 'kg', actual: Math.round(kg), perHour: rate(kg), workers: [] })
  }

  // sieved — kg of flour logged into sub-lots, by creation time
  {
    const lots = await SubLot.find({ orgId, createdAt: { $gte: from, $lt: to } }).select('kg').lean()
    let kg = 0
    for (const l of lots) kg += Number((l as any).kg) || 0
    stages.push({ stage: 'sieved', unit: 'kg', actual: Math.round(kg), perHour: rate(kg), workers: [] })
  }

  // batch_coded / labeled / packed — units from pack tallies, by entry time, attributed per worker
  for (const { stage, taskType } of PACK_STAGES) {
    const tallies = await PackTally.find({ orgId, taskType, createdAt: { $gte: from, $lt: to } })
      .select('count loggedByName').lean()
    let total = 0
    const byName = new Map<string, number>()
    for (const t of tallies as { count?: unknown; loggedByName?: unknown }[]) {
      const c = Number(t.count) || 0
      total += c
      const name = (typeof t.loggedByName === 'string' && t.loggedByName.trim()) || 'Unattributed'
      byName.set(name, (byName.get(name) ?? 0) + c)
    }
    const workers: WorkerRate[] = [...byName.entries()]
      .map(([name, actual]) => ({ name, actual, perHour: rate(actual) }))
      .sort((a, b) => b.actual - a.actual)
    stages.push({ stage, unit: 'units', actual: total, perHour: rate(total), workers })
  }

  // dispatched — units on dispatched challans, by dispatch time
  {
    const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, dispatchedAt: { $gte: from, $lt: to } })
      .select('dispatchedAt lines').lean()
    let units = 0
    for (const ch of challans) {
      if (!inWin((ch as any).dispatchedAt)) continue
      for (const l of (((ch as any).lines ?? []) as any[])) units += l.dispatchedUnits ?? 0
    }
    stages.push({ stage: 'dispatched', unit: 'units', actual: units, perHour: rate(units), workers: [] })
  }

  return { from: from.toISOString(), to: to.toISOString(), hours: Math.round(hours * 10) / 10, stages }
}
