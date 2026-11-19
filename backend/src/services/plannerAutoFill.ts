import PlanCell from '../models/PlanCell'
import { buildPlanner, plannerToday } from './plannerBoard'
import { calendarSettings, shiftDate } from './attendanceCalendar'
import { weekdayOf } from './calendarDay'
import { applyPatches, type CellPatch } from './plannerCells'

// Filling follows Dispatch by itself (2026-11-19, ops, with the owner's 2026-11-06 "nothing lands on a day
// automatically" rule lifted for filling only): whatever a planned dispatch still needs filled goes on the last
// working day before it. Those cells are the app's (source 'auto'): they move and resize with the dispatch until a
// planner moves or types over one, which makes it theirs and leaves it where they put it. Filling whose day has
// already gone is not placed; the Work tab shows it as Left.

export interface AutoDispatch { date: string; planned: number; done: number | null; shipped: boolean }
export interface AutoFilling { date: string; planned: number; done: number | null; managed: boolean }

/** How many days back filling and shipments are counted. Filling done last week can still be on the shelf for a
 *  dispatch this week; anything older is taken as gone. */
export const LOOKBACK_DAYS = 7
const HORIZON_DAYS = 28

/** The last working day before `date`, or null when none in the 14 days before it. */
export function fillDayFor(date: string, isWorking: (d: string) => boolean): string | null {
  for (let i = 1; i <= 14; i++) { const d = shiftDate(date, -i); if (isWorking(d)) return d }
  return null
}

/**
 * The app's filling for one product, day by day (pure). Filling the planner placed (and anything the app placed that
 * has a count or a gone day, so is history now) is stock: each dispatch, earliest first, takes from filling on or
 * before its day. What a dispatch from today on still lacks goes on its fill day, unless that day has gone or holds
 * the planner's own filling (theirs to change).
 */
export function autoFilling(today: string, isWorking: (d: string) => boolean, dispatch: AutoDispatch[], filling: AutoFilling[]): Map<string, number> {
  const stock = filling.filter(f => !f.managed)
    .map(f => ({ date: f.date, left: f.date < today ? f.done ?? f.planned : Math.max(f.planned, f.done ?? 0) }))
    .filter(f => f.left > 0).sort((a, b) => a.date.localeCompare(b.date))
  const handDays = new Set(filling.filter(f => !f.managed).map(f => f.date))
  // Gone days need what shipped; today and later what is planned (today's plan already counts what has shipped).
  const needs = dispatch.map(d => ({ date: d.date, units: d.date < today ? (d.shipped ? d.done ?? 0 : 0) : Math.max(d.planned, d.shipped ? d.done ?? 0 : 0) }))
    .filter(d => d.units > 0).sort((a, b) => a.date.localeCompare(b.date))
  const out = new Map<string, number>()
  for (const n of needs) {
    let need = n.units
    for (const s of stock) {
      if (s.date > n.date || !need) break
      const take = Math.min(s.left, need)
      s.left -= take; need -= take
    }
    if (!need || n.date <= today) continue
    const day = fillDayFor(n.date, isWorking)
    if (!day || day < today || handDays.has(day)) continue
    out.set(day, (out.get(day) ?? 0) + need)
  }
  return out
}

/**
 * Bring the app's filling in line with the plan for these products (all when omitted). Rewrites only the app's own
 * cells from today on with no count entered; a new one takes the section's crew, as any new cell does.
 * dryRun: work it out and say what would change, write nothing.
 */
export async function syncAutoFilling(orgId: string, uid: string, skus?: string[], opts: { dryRun?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date()
  const { today } = await plannerToday(orgId, now)
  const [plan, cal, managedCells] = await Promise.all([
    buildPlanner(orgId, shiftDate(today, -LOOKBACK_DAYS), now, LOOKBACK_DAYS + HORIZON_DAYS),
    calendarSettings(orgId),
    PlanCell.find({ orgId, step: 'filling_casing', source: 'auto', doneUnits: null, date: { $gte: today, $lte: shiftDate(today, HORIZON_DAYS - 1) }, ...(skus ? { ourSku: { $in: skus } } : {}) }).select('ourSku date plannedUnits').lean(),
  ])
  const isWorking = (d: string) => !cal.weeklyOffDays.includes(weekdayOf(d)) && !cal.holidays.has(d)
  const managed = new Map<string, Map<string, number>>()
  for (const c of managedCells as any[]) { const m = managed.get(c.ourSku) ?? new Map(); m.set(c.date, c.plannedUnits ?? 0); managed.set(c.ourSku, m) }
  const want = skus ? new Set(skus) : null
  const patches: CellPatch[] = []
  const changes: { ourSku: string; name: string; date: string; from: number; to: number }[] = []
  for (const r of plan.products) {
    if (want && !want.has(r.ourSku)) continue
    const fill = r.steps.find(s => s.step === 'filling_casing')
    const mine = managed.get(r.ourSku) ?? new Map<string, number>()
    const next = fill?.on
      ? autoFilling(today, isWorking,
        (r.steps.find(s => s.step === 'dispatch')?.cells ?? []).map(c => ({ date: c.date, planned: c.plannedUnits, done: c.doneUnits, shipped: !!c.shipped })),
        fill.cells.map(c => ({ date: c.date, planned: c.plannedUnits, done: c.doneUnits, managed: mine.has(c.date) })))
      : new Map<string, number>()
    for (const date of [...new Set([...mine.keys(), ...next.keys()])].sort()) {
      const from = mine.get(date) ?? 0, to = next.get(date) ?? 0
      if (from === to) continue
      changes.push({ ourSku: r.ourSku, name: r.displayName, date, from, to })
      patches.push(to ? { ourSku: r.ourSku, step: 'filling_casing', date, plannedUnits: to, auto: true } : { ourSku: r.ourSku, step: 'filling_casing', date, plannedUnits: 0, assignees: [] })
    }
  }
  if (opts.dryRun || !patches.length) return { changes, applied: 0 }
  let applied = 0
  for (let i = 0; i < patches.length; i += 500) applied += (await applyPatches(orgId, uid, patches.slice(i, i + 500), now)).applied
  return { changes, applied }
}

// One sync at a time per org (this instance): two quick saves must not each write from what they read before the other.
const running = new Map<string, Promise<unknown>>()

/** After a plan write: re-sync filling for the products whose dispatch or filling it touched. Never fails the write. */
export async function afterPlanWrite(orgId: string, uid: string, touched: { ourSku: string; step: string }[] | 'all') {
  const skus = touched === 'all' ? undefined : [...new Set(touched.filter(t => t.step === 'dispatch' || t.step === 'filling_casing').map(t => t.ourSku))]
  if (skus && !skus.length) return
  const run = (running.get(orgId) ?? Promise.resolve()).catch(() => {}).then(() => syncAutoFilling(orgId, uid, skus))
  running.set(orgId, run)
  try { await run } catch (err) { console.error('[planner] auto filling failed', err) }
  finally { if (running.get(orgId) === run) running.delete(orgId) }
}
