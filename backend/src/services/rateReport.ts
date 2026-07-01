// Observed task-rate report. For each completed task we know durationMinutes (actual)
// and the volume it processed (snapshotted at creation). Over IST date-range windows,
// aggregate per task type: weighted observed per-unit rate (Σ duration / Σ volume) plus
// median duration, alongside the configured model. Read-only.
import Task from '../models/Task'
import { startOfIstDay } from './fgValueReport'
import { DEFAULT_DURATION_MODEL, DurationModel, loadDurationOverrides, unitBasisFor, benchmarkKeyFor } from './durations'

const DAY_MS = 24 * 60 * 60 * 1000

export interface RateTaskInput {
  taskType: string
  unitBasis: 'kg' | 'units' | 'none'
  volume: number
  durationMinutes: number
  completedAt: Date
  fillMethod?: 'machine' | 'manual' | null
}
export interface RateRow {
  taskType: string
  basis: string
  n: number
  totalDurationMinutes: number
  totalVolume: number
  observedPerUnit: number | null
  medianDurationMinutes: number
  configuredSetupMinutes: number
  configuredPerUnitMinutes: number
}
export interface RateWindow { key: string; label: string; from: Date; to: Date; rows: RateRow[] }
export interface RateReport { asOf: Date; windows: RateWindow[] }

function median(nums: number[]): number {
  if (nums.length === 0) return 0
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

export function aggregateRates(
  tasks: RateTaskInput[],
  configured: Record<string, DurationModel>,
  now: Date,
  custom?: { from: Date; to: Date } | null,
): RateReport {
  const startToday = startOfIstDay(now)
  const startTomorrow = new Date(startToday.getTime() + DAY_MS)
  const trailing = (n: number) => new Date(startToday.getTime() - (n - 1) * DAY_MS)
  const defs: { key: string; label: string; from: Date; to: Date }[] = [
    { key: 'today', label: 'Today', from: startToday, to: startTomorrow },
    { key: 'yesterday', label: 'Yesterday', from: new Date(startToday.getTime() - DAY_MS), to: startToday },
    { key: 'last7', label: 'Last 7 days', from: trailing(7), to: startTomorrow },
    { key: 'last30', label: 'Last 30 days', from: trailing(30), to: startTomorrow },
    { key: 'last90', label: 'Last 90 days', from: trailing(90), to: startTomorrow },
  ]
  if (custom) {
    defs.push({
      key: 'custom', label: 'Custom range',
      from: startOfIstDay(custom.from),
      to: new Date(startOfIstDay(custom.to).getTime() + DAY_MS), // inclusive of the end day
    })
  }

  // Per window: taskType → accumulator
  // ratedDur/ratedVol accumulate only over tasks that can actually inform a per-unit rate
  // (volume-basis tasks with volume > 0) — legacy pre-feature tasks default volume to 0
  // and would otherwise inflate the rate's numerator without contributing to its denominator.
  interface Acc { basis: string; n: number; totalDur: number; totalVol: number; ratedDur: number; ratedVol: number; durs: number[] }
  const buckets = defs.map(() => new Map<string, Acc>())

  for (const t of tasks) {
    const ts = t.completedAt.getTime()
    for (let i = 0; i < defs.length; i++) {
      const w = defs[i]
      if (ts < w.from.getTime() || ts >= w.to.getTime()) continue
      const key = benchmarkKeyFor(t.taskType, t.fillMethod)
      let acc = buckets[i].get(key)
      if (!acc) { acc = { basis: t.unitBasis, n: 0, totalDur: 0, totalVol: 0, ratedDur: 0, ratedVol: 0, durs: [] }; buckets[i].set(key, acc) }
      acc.n += 1
      acc.totalDur += t.durationMinutes
      acc.totalVol += t.volume
      if (t.unitBasis !== 'none' && t.volume > 0) {
        acc.ratedDur += t.durationMinutes
        acc.ratedVol += t.volume
      }
      acc.durs.push(t.durationMinutes)
    }
  }

  const windows: RateWindow[] = defs.map((w, i) => {
    const rows: RateRow[] = [...buckets[i].entries()].map(([taskType, a]) => {
      const cfg = configured[taskType] ?? DEFAULT_DURATION_MODEL[taskType] ?? { setupMinutes: 0, perUnitMinutes: 0 }
      return {
        taskType,
        basis: a.basis,
        n: a.n,
        totalDurationMinutes: a.totalDur,
        totalVolume: a.ratedVol,
        observedPerUnit: a.ratedVol > 0 ? a.ratedDur / a.ratedVol : null,
        medianDurationMinutes: median(a.durs),
        configuredSetupMinutes: cfg.setupMinutes,
        configuredPerUnitMinutes: cfg.perUnitMinutes,
      }
    }).sort((x, y) => y.n - x.n || x.taskType.localeCompare(y.taskType))
    return { ...w, rows }
  })

  return { asOf: now, windows }
}

export async function computeRateReport(
  orgId: string, opts: { now?: Date; custom?: { from: Date; to: Date } | null } = {},
): Promise<RateReport> {
  const now = opts.now ?? new Date()
  const earliest = new Date(startOfIstDay(now).getTime() - 89 * DAY_MS)
  const floor = opts.custom ? new Date(Math.min(earliest.getTime(), startOfIstDay(opts.custom.from).getTime())) : earliest

  const docs = await Task.find({
    orgId, status: 'done',
    completedAt: { $gte: floor },
    durationMinutes: { $ne: null },
  }).select('taskType unitBasis volume durationMinutes completedAt fillMethod').lean()

  const tasks: RateTaskInput[] = docs.map(d => ({
    taskType: d.taskType as string,
    // Legacy tasks created before this feature have no unitBasis — derive from taskType.
    unitBasis: (d.unitBasis as RateTaskInput['unitBasis']) ?? unitBasisFor(d.taskType as string),
    volume: Number(d.volume) || 0,
    durationMinutes: Number(d.durationMinutes) || 0,
    completedAt: d.completedAt as Date,
    fillMethod: (d.fillMethod as 'machine' | 'manual' | undefined) ?? null,
  }))

  const overrides = await loadDurationOverrides(orgId)
  const configured: Record<string, DurationModel> = { ...DEFAULT_DURATION_MODEL, ...overrides }
  return aggregateRates(tasks, configured, now, opts.custom ?? null)
}
