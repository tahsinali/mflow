import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import User from '../models/User'
import { producedFromTask, taskLabel, QTY_TASK_TYPES } from './workHistory'

// Worker productivity trend — output measured against each worker's OWN normal, so units cancel.
//
// A worker does heterogeneous tasks (a miller makes kg, a packer makes units across several steps).
// You can't add kg and units, so every completed task is scored as a ratio to that worker's own
// 90-day average output for that task type: 910 kg milled ÷ their 820 kg normal = 1.11 (111%). Now
// everything is a dimensionless "% of my own normal" and CAN share one axis. A day's index is the
// (count-weighted) mean of that day's task ratios; a window's index is the mean of its active days'
// indices. 100% = the worker's own long-run normal; the 90-day window sits near 100 by construction,
// and 7-day / 30-day read as recent form vs that normal.
//
// Attribution is `Task.assignedTo` (the worker who claimed + completed the task), matching Work
// History. Only DONE quantity-bearing tasks count. Days not worked are simply absent — never counted
// as zero — so a weekend can't drag anyone down.

const MIN_SAMPLES = 5           // a task type needs this many done tasks in 90d before it gets an index
const LOOKBACK_DAYS = 90
const IST = 5.5 * 3600 * 1000
const DAY = 24 * 3600 * 1000

// UTC instant of IST-midnight for the IST day containing `d`.
const istMidnight = (d: Date): number => {
  const t = new Date(d.getTime() + IST)
  t.setUTCHours(0, 0, 0, 0)
  return t.getTime() - IST
}
// IST calendar-day key (YYYY-MM-DD) for an instant.
const istDay = (ms: number): string => new Date(ms + IST).toISOString().slice(0, 10)
const round = (n: number) => Math.round(n)
const pct = (n: number) => Math.round(n * 100)

export interface TaskTypeBreakdown {
  taskType: string
  label: string
  unit: 'kg' | 'units'
  sampleCount: number          // done tasks of this type in the 90d window
  building: boolean            // sampleCount < MIN_SAMPLES — not enough history to index yet
  baseline: number | null      // worker's own 90d avg output per task (their normal), null if building
  recentAvg: number | null     // avg output per task over the last 7 days, null if none
  indexPct: number | null      // round(recentAvg / baseline * 100), null if building or no recent work
}

export interface WorkerTrendCore {
  d7: number | null            // 7-day self-index (% of own normal)
  d30: number | null
  d90: number | null           // ~100 by construction — the long-run normal itself
  activeDays: number           // distinct days worked in the 90d window
  status: 'ok' | 'building' | 'none'
  flag: 'falling' | 'watch' | null
  series: { date: string; index: number }[]   // daily index, chronological
}

export interface WorkerTrend extends WorkerTrendCore {
  uid: string
  displayName: string
  roles: string[]
  breakdown: TaskTypeBreakdown[]
}

export type RosterRow = Omit<WorkerTrend, 'breakdown'>

interface Entry { taskType: string; qty: number; unit: 'kg' | 'units'; dayMid: number; dayKey: string }

// Pure core: given ONE worker's done quantity-bearing tasks + their jobs, compute the trend.
export function trendFromTasks(tasks: any[], jobById: Map<string, any>, now: Date): WorkerTrendCore & { breakdown: TaskTypeBreakdown[] } {
  const win90Start = istMidnight(now) - (LOOKBACK_DAYS - 1) * DAY
  const win30Start = istMidnight(now) - 29 * DAY
  const win7Start = istMidnight(now) - 6 * DAY

  // 1. Turn each task into a produced-quantity entry (drop tasks with no countable output).
  const entries: Entry[] = []
  for (const t of tasks) {
    const p = producedFromTask(t, jobById.get(String(t.jobId)))
    if (p.qty == null || p.unit == null) continue
    const when = t.completedAt ? new Date(t.completedAt).getTime() : null
    if (when == null || when < win90Start) continue
    entries.push({ taskType: t.taskType, qty: p.qty, unit: p.unit, dayMid: istMidnight(new Date(when)), dayKey: istDay(when) })
  }

  // 2. Per-task-type baseline = the worker's own mean output per task over the window.
  const byType = new Map<string, Entry[]>()
  for (const e of entries) (byType.get(e.taskType) ?? byType.set(e.taskType, []).get(e.taskType)!).push(e)

  const baselineOf = new Map<string, number>()   // only for indexed (non-building) types
  const breakdown: TaskTypeBreakdown[] = []
  for (const [type, es] of byType) {
    const building = es.length < MIN_SAMPLES
    const baseline = es.reduce((s, e) => s + e.qty, 0) / es.length
    const recent = es.filter((e) => e.dayMid >= win7Start)
    const recentAvg = recent.length ? recent.reduce((s, e) => s + e.qty, 0) / recent.length : null
    if (!building && baseline > 0) baselineOf.set(type, baseline)
    breakdown.push({
      taskType: type,
      label: taskLabel(type),
      unit: es[0].unit,
      sampleCount: es.length,
      building,
      baseline: building ? null : round(baseline),
      recentAvg: recentAvg == null ? null : round(recentAvg),
      indexPct: building || recentAvg == null ? null : pct(recentAvg / baseline),
    })
  }
  breakdown.sort((a, b) => a.label.localeCompare(b.label))

  // 3. Score each indexed task as a ratio to its baseline, bucket by IST day.
  const days = new Map<string, { dayMid: number; ratios: number[] }>()
  for (const e of entries) {
    const baseline = baselineOf.get(e.taskType)
    if (baseline == null) continue           // building type — excluded from the index
    const bucket = days.get(e.dayKey) ?? days.set(e.dayKey, { dayMid: e.dayMid, ratios: [] }).get(e.dayKey)!
    bucket.ratios.push(e.qty / baseline)
  }

  // 4. Daily index (mean of that day's ratios); window index (mean of active days' daily indices).
  const dayList = [...days.values()].sort((a, b) => a.dayMid - b.dayMid)
  const dayIndex = (d: { ratios: number[] }) => d.ratios.reduce((s, r) => s + r, 0) / d.ratios.length
  const series = dayList.map((d) => ({ date: istDay(d.dayMid), index: pct(dayIndex(d)) }))
  const windowIndex = (start: number): number | null => {
    const inWin = dayList.filter((d) => d.dayMid >= start)
    if (!inWin.length) return null
    return pct(inWin.reduce((s, d) => s + dayIndex(d), 0) / inWin.length)
  }

  const status: WorkerTrendCore['status'] = entries.length === 0 ? 'none' : baselineOf.size === 0 ? 'building' : 'ok'
  const d7 = windowIndex(win7Start), d30 = windowIndex(win30Start), d90 = windowIndex(win90Start)

  let flag: WorkerTrendCore['flag'] = null
  if (status === 'ok' && d7 != null && d90 != null) {
    if (d7 <= d90 - 10) flag = 'falling'
    else if (d7 <= d90 - 5) flag = 'watch'
  }

  return { d7, d30, d90, activeDays: dayList.length, status, flag, series, breakdown }
}

// Load one worker's done quantity-bearing tasks in the window + the jobs they belong to.
async function loadWorkerTasks(orgId: string, uid: string, win90Start: number, now: Date) {
  const tasks = await Task.find({
    orgId, assignedTo: uid, status: 'done',
    taskType: { $in: QTY_TASK_TYPES as unknown as string[] },
    completedAt: { $gte: new Date(win90Start), $lte: now },
  }).select('taskType completedAt completionData jobId assignedTo assignedToName').lean()
  return tasks as any[]
}

async function jobsFor(tasks: any[]): Promise<Map<string, any>> {
  const jobIds = [...new Set(tasks.map((t) => String(t.jobId)).filter(Boolean))]
  if (!jobIds.length) return new Map()
  const jobs = await ProductionJob.find({ _id: { $in: jobIds } })
    .select('targetUnits packedUnits milledTotalKg').lean()
  return new Map(jobs.map((j) => [String(j._id), j]))
}

// Resolve display names + roles for a set of firebase UIDs, falling back to the name stored on the
// task (assignedToName) and finally the raw uid, so the roster works even before User docs exist.
async function resolveWorkers(orgId: string, uids: string[], nameHint: Map<string, string>) {
  const users = await User.find({ orgId, firebaseUid: { $in: uids } })
    .select('firebaseUid displayName roles').lean()
  const byUid = new Map(users.map((u: any) => [u.firebaseUid as string, u]))
  return (uid: string): { displayName: string; roles: string[] } => {
    const u = byUid.get(uid)
    return {
      displayName: (u?.displayName as string) || nameHint.get(uid) || uid,
      roles: (u?.roles as string[]) ?? [],
    }
  }
}

// One worker's full trend (drill-in page + a worker's own self-view).
export async function computeWorkerTrend(orgId: string, uid: string, now: Date = new Date()): Promise<WorkerTrend> {
  const win90Start = istMidnight(now) - (LOOKBACK_DAYS - 1) * DAY
  const tasks = await loadWorkerTasks(orgId, uid, win90Start, now)
  const jobById = await jobsFor(tasks)
  const core = trendFromTasks(tasks, jobById, now)
  const nameHint = new Map<string, string>()
  for (const t of tasks) if (t.assignedToName) nameHint.set(uid, String(t.assignedToName))
  const resolve = await resolveWorkers(orgId, [uid], nameHint)
  const who = resolve(uid)
  return { uid, ...who, ...core }
}

// The oversight roster — every worker with quantity-bearing output in the window, decliners first.
export async function computeRoster(orgId: string, now: Date = new Date()): Promise<RosterRow[]> {
  const win90Start = istMidnight(now) - (LOOKBACK_DAYS - 1) * DAY
  const tasks = await Task.find({
    orgId, status: 'done',
    taskType: { $in: QTY_TASK_TYPES as unknown as string[] },
    completedAt: { $gte: new Date(win90Start), $lte: now },
  }).select('taskType completedAt completionData jobId assignedTo assignedToName').lean() as any[]

  const jobById = await jobsFor(tasks)
  const byWorker = new Map<string, any[]>()
  const nameHint = new Map<string, string>()
  for (const t of tasks) {
    const uid = t.assignedTo ? String(t.assignedTo) : ''
    if (!uid) continue
    ;(byWorker.get(uid) ?? byWorker.set(uid, []).get(uid)!).push(t)
    if (t.assignedToName) nameHint.set(uid, String(t.assignedToName))
  }

  const resolve = await resolveWorkers(orgId, [...byWorker.keys()], nameHint)
  const rows: RosterRow[] = []
  for (const [uid, wtasks] of byWorker) {
    const core = trendFromTasks(wtasks, jobById, now)
    const { breakdown, ...rest } = core
    rows.push({ uid, ...resolve(uid), ...rest })
  }

  // Decliners first: worst (d7 − d90) among indexed workers, then building, then none.
  const rank = (r: RosterRow) => (r.status === 'ok' ? 0 : r.status === 'building' ? 1 : 2)
  const gap = (r: RosterRow) => (r.d7 != null && r.d90 != null ? r.d7 - r.d90 : Infinity)
  rows.sort((a, b) => rank(a) - rank(b) || gap(a) - gap(b) || a.displayName.localeCompare(b.displayName))
  return rows
}
