import type { Task } from './types'

// Jobs whose deadline is within this many days of today count toward "to do now".
const NEAR_DAYS = 3

const MS_PER_DAY = 86_400_000

export interface VarietyRun {
  variety: string // grainVariety
  leadTask: Task // deterministic lead (see sort below)
  tasks: Task[] // all contributing tasks for this variety (one per SKU job)
  toNowKg: number // sum of qty for contributing jobs with deadline within NEAR_DAYS of today
  laterKg: number // sum of qty for contributing jobs with deadline beyond NEAR_DAYS
  daySplit: { label: string; kg: number }[] // e.g. [{label:'today',kg:80},{label:'tomorrow',kg:50},{label:'+2 days',kg:70}]
  soonestDeadline: number // ms timestamp of the earliest contributing deadline
  orders: { product: string; skuShortLabel?: string; clientName?: string; qty: number; deadline: number; shortId?: string }[] // for the expandable "N orders" list
  nearJobIds: string[] // job ids within the run horizon (the "to do now" set) — scopes merged completion + attribution to exactly what the headline qty (toNowKg) covers
}

// Midnight (local) of the day containing `ms`.
function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// Whole calendar days from today to the given deadline. Negative = overdue.
// Assumes host tz == mill tz (single-site app); Math.round (not floor) keeps the
// day count DST-safe, since a 23h/25h transition day skews the raw quotient by ±1h.
export function daysFromToday(deadlineMs: number, nowMs: number): number {
  return Math.round((startOfDay(deadlineMs) - startOfDay(nowMs)) / MS_PER_DAY)
}

// Whole calendar days from today to an ISO deadline string; +Infinity if missing/invalid.
export function daysUntil(deadline?: string): number {
  if (!deadline) return Infinity
  const ms = Date.parse(deadline)
  if (Number.isNaN(ms)) return Infinity
  return daysFromToday(ms, Date.now())
}

// Due-date bucket for the queue divider: today-or-overdue = "now", else "later".
export function bucketOf(dueMs: number, nowMs: number): 'now' | 'later' {
  return daysFromToday(dueMs, nowMs) <= 0 ? 'now' : 'later'
}

function bucketLabel(days: number): string {
  if (days <= 0) return 'today' // overdue collapses into "today"
  if (days === 1) return 'tomorrow'
  return `+${days} days`
}

// qty (kg) — missing treated as 0 for sums.
function jobQty(task: Task): number {
  return task.jobId?.qty ?? 0
}

// Bucketing date (ms) for a task — the job's DISPATCH date (deliveryDeadline = the PO target date),
// so every stage of a job shows/sorts by the one ship date the worker cares about. We deliberately do
// NOT use the per-stage backward-scheduled `task.dueDate` here: it differs by stage (milling is due a
// day before quality), which made the miller's run card and the QM's task card show different dates
// for the same job. Fall back to `task.dueDate` only for legacy jobs missing a deadline. -> +Infinity.
function jobDeadline(task: Task): number {
  const raw = task.jobId?.deliveryDeadline ?? task.dueDate
  if (!raw) return Infinity
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? Infinity : ms
}

// Group the role's populated /my tasks into one run per variety. `horizonDays` is the org's
// configurable run horizon (settings.runHorizonDays) — orders due within it fold into the "to do
// now" headline; later orders show as "Coming up". Defaults to NEAR_DAYS for callers without config.
export function groupByVariety(tasks: Task[], horizonDays: number = NEAR_DAYS): VarietyRun[] {
  const now = Date.now()

  // 1. Group by variety, skipping tasks with no populated job or no variety.
  const groups = new Map<string, Task[]>()
  for (const task of tasks) {
    const variety = task.jobId?.grainVariety
    if (!task.jobId || !variety) continue
    const group = groups.get(variety)
    if (group) group.push(task)
    else groups.set(variety, [task])
  }

  const runs: VarietyRun[] = []

  for (const [variety, group] of groups) {
    // 2a. Display order for the orders list: deadline asc, then qty desc, then job _id asc.
    const sorted = [...group].sort((a, b) => {
      const da = jobDeadline(a)
      const db = jobDeadline(b)
      if (da !== db) return da - db
      const qa = jobQty(a)
      const qb = jobQty(b)
      if (qa !== qb) return qb - qa
      return (a.jobId?._id ?? '').localeCompare(b.jobId?._id ?? '')
    })
    // 2b. Lead = the step to act on FIRST, chosen by WORKFLOW ORDER, not deadline. An already-claimed
    // (in_progress) step wins; otherwise the earliest incomplete step by `sequence` (Sieve Setup before
    // Sieve Run), then earliest deadline as tiebreak. This keeps the run card's form on the first step —
    // it never opens on a later/aux step (e.g. a folded-in post-run clean) just because it's due sooner.
    const leadTask = [...group].sort((a, b) => {
      const ap = a.status === 'in_progress' ? 0 : 1
      const bp = b.status === 'in_progress' ? 0 : 1
      if (ap !== bp) return ap - bp
      if (a.sequence !== b.sequence) return a.sequence - b.sequence
      const da = jobDeadline(a)
      const db = jobDeadline(b)
      if (da !== db) return da - db
      return (a.jobId?._id ?? '').localeCompare(b.jobId?._id ?? '')
    })[0]

    // 3. Near-horizon split + day buckets.
    let toNowKg = 0
    let laterKg = 0
    const buckets = new Map<number, number>() // daysFromToday -> kg (near jobs only)
    const nearJobIds: string[] = []

    for (const task of group) {
      const qty = jobQty(task)
      const deadline = jobDeadline(task)
      // Jobs with no usable deadline sort as "later" (defensive; real data has deadlines).
      const days = deadline === Infinity ? horizonDays + 1 : daysFromToday(deadline, now)
      if (days <= horizonDays) {
        toNowKg += qty
        const id = task.jobId?._id
        if (id) nearJobIds.push(id)
        const bucketKey = Math.max(days, 0) // overdue collapses into "today" (0)
        buckets.set(bucketKey, (buckets.get(bucketKey) ?? 0) + qty)
      } else {
        laterKg += qty
      }
    }

    const daySplit = [...buckets.entries()]
      .sort(([a], [b]) => a - b)
      .map(([days, kg]) => ({ label: bucketLabel(days), kg }))

    // 4. Soonest deadline across contributing jobs.
    const soonestDeadline = Math.min(...sorted.map(jobDeadline))

    // 5. One order entry per contributing job.
    const orders = sorted.map((task) => ({
      product: task.jobId?.product ?? '',
      skuShortLabel: task.jobId?.skuShortLabel,
      clientName: task.jobId?.clientName,
      qty: jobQty(task),
      deadline: jobDeadline(task),
      shortId: task.jobId?.shortId,
    }))

    runs.push({
      variety,
      leadTask,
      tasks: sorted,
      toNowKg,
      laterKg,
      daySplit,
      soonestDeadline,
      orders,
      nearJobIds,
    })
  }

  // 6. Card sort: soonest deadline asc, then toNowKg desc.
  runs.sort((a, b) => {
    if (a.soonestDeadline !== b.soonestDeadline) return a.soonestDeadline - b.soonestDeadline
    return b.toNowKg - a.toNowKg
  })

  return runs
}

// Group COMPLETED / reopenable consolidated tasks by the actual run they were finished in — NOT by
// variety. groupByVariety lumps every same-variety task it's given into one card; for the reopen
// window that merges many separate runs into a single card ("18 orders" when the run was 6) and makes
// Reopen target the wrong lead — often an older job whose downstream already moved, so the reopen
// throws and is swallowed. Run identity = the lead job id: stamped on followers as
// completionData.leadJobId; the run's own lead task has no leadJobId, so its id is its own job.
export function groupCompletedRuns(tasks: Task[], horizonDays: number = NEAR_DAYS): VarietyRun[] {
  const byRun = new Map<string, Task[]>()
  for (const t of tasks) {
    const key = String((t.completionData?.leadJobId as string | undefined) ?? t.jobId?._id ?? t._id)
    const g = byRun.get(key)
    if (g) g.push(t)
    else byRun.set(key, [t])
  }
  // Each partition is one run (one variety) → groupByVariety yields exactly one VarietyRun. Pin its
  // leadTask to the real lead (the member whose job IS the run's lead job) so Reopen targets it.
  return [...byRun.entries()].flatMap(([key, group]) =>
    groupByVariety(group, horizonDays).map(run => {
      const realLead = group.find(t => t.jobId?._id === key)
      return realLead ? { ...run, leadTask: realLead } : run
    }),
  )
}
