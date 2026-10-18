import PlanCell from '../models/PlanCell'
import PlanTask from '../models/PlanTask'
import PlannerProduct from '../models/PlannerProduct'
import RhythmSlot from '../models/RhythmSlot'
import { loadPlannerConfig } from './plannerConfig'
import { openDemand } from './plannerDemand'
import { plannerToday } from './plannerBoard'
import { enrolledWorkers, employedOn } from './attendanceCalendar'
import { windowDates, isGuest, type Step } from './plannerMath'
import { fillFromRhythm, type EngineDemand, type EngineSlot } from './plannerRhythm'

// Fill from rhythm against the real plan (rhythm plan, decisions 5 + 6). Loads everything, works out what is
// still to fill, runs the pure engine and writes its result — replacing only the rhythm's own earlier output.
//   - Days before today are never touched.
//   - Cells edited by hand (no `source`) or with an actual entered are kept, and their filling counts as
//     already planned. So is filling done or planned before the window, less what has already shipped.
//   - Routine tasks: the rhythm's earlier ones in the window are replaced; one edited by hand is kept.

export interface FillOverflow { familyId: string; ourSku: string; displayName: string; step: Step; units: number; by: string; brand: string | null; poNumbers: string[] }
export interface FillResult { days: number; cells: number; tasks: number; kept: number; overflow: FillOverflow[] }

// What a fill of the window starting `start` works from: the days still to plan (today on), the families' products,
// open orders, what is already in the plan, and what is still to fill — each order's remaining units, earliest due
// first, less filling done or planned by hand (and before the window, less what has shipped). Shared by Fill from
// rhythm and Plan like last week.
// replaces: the sources this run rewrites (its own earlier output); every other cell in the window is kept.
export async function fillContext(orgId: string, start: string, now: Date, replaces: ('rhythm' | 'auto')[] = ['rhythm']) {
  const { tz, today } = await plannerToday(orgId, now)
  const dates = windowDates(start).filter(d => d >= today)
  const [cfg, slots, demand, products, workers] = await Promise.all([
    loadPlannerConfig(orgId),
    RhythmSlot.find({ orgId }).lean(),
    dates.length ? openDemand(orgId, tz, now) : Promise.resolve([]),
    PlannerProduct.find({ orgId, familyId: { $ne: null } }).select('ourSku displayName familyId packSizeGrams onRolls').lean(),
    enrolledWorkers(orgId),
  ])
  const famIds = new Set(cfg.families.map(f => f.id))
  const prods = (products as any[]).filter(p => famIds.has(String(p.familyId)))
  const prodOf = new Map(prods.map(p => [p.ourSku as string, p]))
  const rows = demand.filter(r => prodOf.has(r.ourSku))
  const earliest = [dates[0] ?? today, ...rows.flatMap(r => r.sos.map(s => s.receivedOn))].sort()[0]
  const existing = prodOf.size && dates.length
    ? await PlanCell.find({ orgId, ourSku: { $in: [...prodOf.keys()] }, date: { $gte: earliest, $lte: dates[dates.length - 1] } }).lean() as any[]
    : []
  const inWindow = new Set(dates)
  const held = existing.filter(c => inWindow.has(c.date) && (!replaces.includes(c.source) || c.doneUnits != null))
  const heldKeys = new Set(held.map(c => `${c.ourSku}|${c.step}|${c.date}`))

  const need: EngineDemand[] = []
  for (const r of rows) {
    const from = r.sos.map(s => s.receivedOn).sort()[0]
    const fill = existing.filter(c => c.ourSku === r.ourSku && c.step === 'filling_casing')
    const before = fill.filter(c => c.date < dates[0] && c.date >= from)
      .reduce((a, c) => a + (c.date < today ? (c.doneUnits ?? c.plannedUnits ?? 0) : (c.plannedUnits ?? 0)), 0)
    const byHand = held.filter(c => c.ourSku === r.ourSku && c.step === 'filling_casing').reduce((a, c) => a + (c.doneUnits ?? c.plannedUnits ?? 0), 0)
    let credit = Math.max(0, before - r.sos.reduce((a, s) => a + s.dispatchedUnits, 0)) + byHand
    for (const s of [...r.sos].sort((a, b) => String(a.target).localeCompare(String(b.target)))) {
      const units = Math.max(0, s.remainingUnits - credit)
      credit = Math.max(0, credit - s.remainingUnits)
      if (!(units > 0 && s.target)) continue
      // Past our target but the PO not expired: fill it first, by its expiry at the latest (Tahsin 2026-10-18).
      if (s.target < (dates[0] ?? today) && s.expiresOn && s.expiresOn >= (dates[0] ?? today)) need.push({ ourSku: r.ourSku, soKey: s.key, target: s.expiresOn, units, overdue: s.target })
      else need.push({ ourSku: r.ourSku, soKey: s.key, target: s.target, units })
    }
  }
  // A person who has left by that date is dropped from it, as every other planner write would refuse them.
  const worker = new Map(workers.map(w => [w.userId, w]))
  const here = (date: string) => (u: string) => isGuest(u) || (!!worker.get(u) && employedOn(worker.get(u)!, date))
  return { tz, today, dates, cfg, slots: slots as any[], prods, prodOf, rows, held, heldKeys, need, here }
}

// dryRun: work it all out and write nothing (to preview a rhythm change).
export async function runFill(orgId: string, uid: string, start: string, now: Date = new Date(), dryRun = false): Promise<FillResult> {
  const { dates, cfg, slots, prods, prodOf, rows, heldKeys, need, here } = await fillContext(orgId, start, now)
  if (!dates.length) return { days: 0, cells: 0, tasks: 0, kept: 0, overflow: [] }

  const result = fillFromRhythm({
    dates,
    products: prods.map(p => ({ ourSku: p.ourSku, familyId: String(p.familyId), packSizeGrams: p.packSizeGrams ?? null, onRolls: !!p.onRolls })),
    families: cfg.families, settings: cfg.settings,
    slots: (slots as any[]).map(s => ({ id: String(s._id), weekday: s.weekday, kind: s.kind, familyId: s.familyId ?? null, step: s.step ?? null, how: s.how ?? 'hand', task: s.task ?? null, assignees: s.assignees ?? [], hours: s.hours, packSizes: s.packSizes ?? [] }) as EngineSlot),
    demand: need,
  })

  const write = result.cells.filter(c => !heldKeys.has(`${c.ourSku}|${c.step}|${c.date}`))

  const so = new Map(rows.flatMap(r => r.sos.map(s => [s.key, s] as const)))
  const overflowOut = () => result.overflow.map(o => {
    const s = o.soKey ? so.get(o.soKey) : undefined
    return { ...o, displayName: prodOf.get(o.ourSku)?.displayName ?? o.ourSku, brand: s?.brand ?? null, poNumbers: s?.poNumbers ?? [] }
  })
  if (dryRun) return { days: dates.length, cells: write.length, tasks: result.tasks.length, kept: result.cells.length - write.length, overflow: overflowOut() }

  await PlanCell.deleteMany({ orgId, date: { $in: dates }, source: 'rhythm', doneUnits: null })
  if (write.length) await PlanCell.bulkWrite(write.map(c => ({
    updateOne: {
      filter: { orgId, ourSku: c.ourSku, step: c.step, date: c.date },
      update: { $set: { plannedUnits: c.plannedUnits, assignees: c.assignees.filter(here(c.date)), doneUnits: null, source: 'rhythm', updatedBy: uid } },
      upsert: true,
    },
  })), { ordered: false })

  const handTasks = await PlanTask.find({ orgId, date: { $in: dates }, kind: 'routine', source: null }).select('date task').lean() as any[]
  const handKey = new Set(handTasks.map(t => `${t.date}|${t.task}`))
  const tasks = result.tasks.filter(t => !handKey.has(`${t.date}|${t.task}`))
  await PlanTask.deleteMany({ orgId, date: { $in: dates }, kind: 'routine', source: 'rhythm' })
  if (tasks.length) await PlanTask.insertMany(tasks.map(t => ({ orgId, date: t.date, kind: 'routine', task: t.task, assignees: t.assignees.filter(here(t.date)), hours: t.hours, source: 'rhythm', updatedBy: uid })))

  return { days: dates.length, cells: write.length, tasks: tasks.length, kept: result.cells.length - write.length, overflow: overflowOut() }
}
