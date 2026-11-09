import PlanCell from '../models/PlanCell'
import PlanTask from '../models/PlanTask'
import PlanCrew from '../models/PlanCrew'
import { saveCrews } from './plannerCrews'
import { fillContext } from './plannerFill'
import { fillFromRhythm, type EngineCell, type EngineOverflow, type EngineProduct, type EngineSlot, type EngineTask } from './plannerRhythm'
import { copyRhythm } from './plannerCopyRhythm'
import { planHours, hoursKey } from './plannerHours'
import { hrHours, capOn } from './plannerConfig'
import { enrolledWorkers, employedOn, shiftDate } from './attendanceCalendar'
import { weekdayOf, stepCoverage, OPTIONAL_STEPS, POUCH_PREP, POUCH_PREP_TASK, needsPouchPrep, type Step } from './plannerMath'

// Plan like last week (Tahsin 2026-10-18): the same people on the same kinds of work on the same weekdays as the
// 7 days before, with the quantities from the open orders. Then say what that costs: overtime per person per day,
// work that does not fit even with overtime, people booked on their day off.
//
//   1. Crews. Each of last week's lines is a (weekday, family, step, how) — how = FFS / small machine / by hand —
//      and each person's share of their day on it (from the plan's hours). Dispatch crews per (weekday, family).
//   2. Slots. Next week, each crew becomes a one-week slot: hours = the crew's average of (their day × their share).
//      A day off next week drops the person — unless they worked that weekday last week too, then they are kept for
//      the hours they did (and flagged as booked on a day off).
//   3. Fill twice with the rhythm engine: within the day, then what did not fit with as much overtime as it takes on
//      the same slots, earliest day first (Tahsin 2026-10-21: nothing is left off the plan, hours are unlimited).
//      What still has no slot at all — no slot for that family / pack size / step on or before its day — goes on its
//      day with nobody on it (uncovered), to assign by hand. An order already past due goes on the first day.
//   4. Routine tasks: last week's, on the same weekday, unless that day already has the same task.
// dryRun = the preview; otherwise it writes like Fill from rhythm: hand-edited lines and lines with a count are
// kept; the app's earlier output (rhythm / auto) in those days is replaced. Days before today are never touched.

export const OT_UNLIMITED = 1e6   // the overtime pass's hours: unlimited (Tahsin 2026-10-21), finite so hours × share stays a number

export interface LikeOt { person: string; date: string; hours: number; cap: number }
// by = the day it was due; on = the day it is planned, with nobody on it.
export interface LikeUncovered { ourSku: string; displayName: string; packSizeGrams: number | null; step: Step; units: number; by: string; on: string; brand: string | null }
export interface LikeResult {
  from: string; to: string; days: number; cells: number; tasks: number; kept: number
  crews: number                 // last week's crews found
  prepCrews: number             // Stickering / Batch-coding Who rows set (days × the two steps)
  fromRhythm: string[]          // days whose weekday had no work last week: planned from the weekly rhythm
  ot: LikeOt[]                  // planned hours over the person's day
  offDay: { person: string; date: string; hours: number }[]
  uncovered: LikeUncovered[]   // planned with nobody on it: no slot could take it
  // Orders this plan does not fill by their date (Tahsin 2026-10-21) — the same test as the grid's at-risk mark.
  atRisk: { ourSku: string; displayName: string; brand: string; poNumbers: string[]; due: string; short: number }[]
}

type Prod = EngineProduct & { displayName: string }

// from: whose crews — 'last_week' (as above), or 'rhythm': the weekly rhythm's slots and routine tasks for every day
// (Fill from rhythm, with the same overtime pass and preview). Plan the week's one button (Tahsin 2026-10-18).
export type PlanFrom = 'last_week' | 'rhythm'
export async function planWeek(orgId: string, uid: string, start: string, now: Date = new Date(), dryRun = true, from: PlanFrom = 'last_week'): Promise<LikeResult> {
  const ctx = await fillContext(orgId, start, now, ['rhythm', 'auto'])
  const { dates, cfg, prodOf, rows, heldKeys, held, need, here } = ctx
  const last = Array.from({ length: 7 }, (_, i) => shiftDate(start, i - 7))
  const empty: LikeResult = { from: last[0], to: last[6], days: 0, cells: 0, tasks: 0, kept: 0, crews: 0, prepCrews: 0, fromRhythm: [], ot: [], offDay: [], uncovered: [], atRisk: [] }
  if (!dates.length) return empty

  const fam = new Map(cfg.families.map(f => [f.id, f]))
  const prods = new Map<string, Prod>([...prodOf.values()].map((p: any) => [p.ourSku as string, { ourSku: p.ourSku, familyId: String(p.familyId), packSizeGrams: p.packSizeGrams ?? null, onRolls: !!p.onRolls, displayName: p.displayName ?? p.ourSku }]))
  const engineProducts = new Map<string, EngineProduct>([...prods.values()].map(p => [p.ourSku, p]))
  const rhythm = (ctx.slots as any[]).map(x => ({ weekday: x.weekday, familyId: x.familyId ?? null, step: x.step ?? null, how: x.how ?? 'hand', assignees: x.assignees ?? [], hours: x.hours }))

  const [lastCells, lastTasks, hr, workers] = await Promise.all([
    PlanCell.find({ orgId, ourSku: { $in: [...prods.keys()] }, date: { $gte: last[0], $lte: last[6] }, plannedUnits: { $gt: 0 }, 'assignees.0': { $exists: true } }).lean() as Promise<any[]>,
    PlanTask.find({ orgId, kind: 'routine', date: { $gte: last[0], $lte: last[6] }, 'assignees.0': { $exists: true } }).lean() as Promise<any[]>,
    hrHours(orgId, [...last, ...dates]),
    enrolledWorkers(orgId),
  ])
  const wOf = new Map(workers.map(w => [w.userId, w]))
  const employed = (u: string, d: string) => { const w = wOf.get(u); return !w || employedOn(w, d) }
  const cap = (u: string, d: string) => capOn(u, d, hr, cfg.teams, employed)

  // ---- 1. last week's crews -------------------------------------------------------------------------
  const work = lastCells.map(c => ({ ourSku: c.ourSku, step: c.step as Step, date: c.date, plannedUnits: c.plannedUnits ?? 0, assignees: (c.assignees ?? []) as string[], shares: (c.shares ?? []) as { person: string; plannedUnits: number }[] }))
  const hrs = planHours(last, work.filter(c => c.step !== 'dispatch'), engineProducts, cfg.families, cfg.settings, rhythm)
  type Crew = { weekday: number; familyId: string; step: Step; how: EngineSlot['how']; people: Map<string, number> }   // person → hours last week
  const crews = new Map<string, Crew>()
  const dayHours = new Map<string, number>()   // person|weekday → hours last week (work + tasks)
  const dispatchCrew = new Map<string, Set<string>>()   // weekday|family → people
  for (const c of work) {
    const p = prods.get(c.ourSku)
    if (!p) continue
    const wd = weekdayOf(c.date)
    if (c.step === 'dispatch') {
      const k = `${wd}|${p.familyId}`
      const set = dispatchCrew.get(k) ?? new Set<string>()
      for (const a of c.assignees) set.add(a)
      dispatchCrew.set(k, set)
      continue
    }
    const h = hrs.cells.get(hoursKey(c))
    const f = fam.get(p.familyId)
    for (const a of c.assignees) {
      const mine = h?.byPerson.get(a) ?? 0
      // Filling: on the family's machine, or by hand; a small-machine family's hand part is a hand slot.
      const how: EngineSlot['how'] = c.step !== 'filling_casing' ? 'hand'
        : f?.filling === 'ffs' ? 'ffs'
        : f?.filling === 'small' && h?.machine === 'small' && (h.machineUnits > 0) && mine >= (h.hours - 1e-9) ? 'small' : 'hand'
      const k = `${wd}|${p.familyId}|${c.step}|${how}`
      const crew = crews.get(k) ?? { weekday: wd, familyId: p.familyId, step: c.step, how, people: new Map() }
      crew.people.set(a, (crew.people.get(a) ?? 0) + mine)
      crews.set(k, crew)
      dayHours.set(`${a}|${wd}`, (dayHours.get(`${a}|${wd}`) ?? 0) + mine)
    }
  }
  for (const t of lastTasks) for (const a of t.assignees ?? []) dayHours.set(`${a}|${weekdayOf(t.date)}`, (dayHours.get(`${a}|${weekdayOf(t.date)}`) ?? 0) + (t.hours ?? 0))

  // ---- 2. next week's slots -------------------------------------------------------------------------
  // A person's day next week: their hours, or — on a day off they worked last week — what they did then.
  const budget = (a: string, d: string) => { const c = cap(a, d); return c > 0 ? c : (dayHours.get(`${a}|${weekdayOf(d)}`) ?? 0) }
  const slotsFor = (extra: (a: string, d: string) => number): EngineSlot[] => {
    const out: EngineSlot[] = []
    for (const d of dates) for (const [k, c] of crews) {
      if (c.weekday !== weekdayOf(d)) continue
      const people = [...c.people.entries()].filter(([a]) => here(d)(a) && budget(a, d) > 0)
      if (!people.length) continue
      // Each person's share of their day on this work, times their day next week (or the overtime allowance).
      const hours = people.reduce((s, [a, h]) => s + extra(a, d) * (h / Math.max(1e-9, dayHours.get(`${a}|${c.weekday}`) ?? 0)), 0) / people.length
      if (hours < 0.05) continue
      out.push({ id: `${k}|${d}`, weekday: c.weekday, kind: 'work', familyId: c.familyId, step: c.step, how: c.how, task: null, assignees: people.map(([a]) => a), hours })
    }
    return out
  }
  if (from === 'rhythm') { crews.clear(); dispatchCrew.clear() }
  // A weekday with nothing at all last week — no crews and no tasks — falls back to the rhythm (every day, from 'rhythm').
  const fromRhythm = from === 'rhythm' ? [...dates]
    : dates.filter(d => ![...crews.values()].some(c => c.weekday === weekdayOf(d)) && !lastTasks.some(t => weekdayOf(t.date) === weekdayOf(d)))
  const rhythmSlots = (extra: boolean): EngineSlot[] => (ctx.slots as any[])
    .filter(x => (x.kind === 'work' || (!extra && x.kind === 'routine')) && fromRhythm.some(d => weekdayOf(d) === x.weekday))
    .map(x => ({ id: `r${extra ? 'ot' : ''}|${x._id}`, weekday: x.weekday, kind: x.kind, familyId: x.familyId ?? null, step: x.step ?? null, how: x.how ?? 'hand', task: x.task ?? null,
      assignees: (x.assignees ?? []) as string[], hours: extra ? OT_UNLIMITED : x.hours, packSizes: x.packSizes ?? [] }))
  const engine = (slots: EngineSlot[], demand: typeof need, prepNeeds: { ourSku: string; step: Step; by: string; units: number }[] = []) =>
    fillFromRhythm({ dates, products: [...engineProducts.values()], families: cfg.families, settings: cfg.settings, slots, demand, prepNeeds })

  // ---- 3. fill: in the day, then the rest with unlimited overtime, then the rest with nobody on it ---------
  // From the rhythm the plan is a straight COPY of the rhythm (plannerCopyRhythm, Tahsin 2026-10-21) — none of the
  // passes below. From last week, the engine fills as before.
  const copied = from === 'rhythm'
    ? copyRhythm({ dates, products: [...engineProducts.values()], families: cfg.families, slots: rhythmSlots(false), demand: need })
    : null
  const noPass = { cells: [] as EngineCell[], tasks: [] as EngineTask[], overflow: [] as EngineOverflow[] }
  const first = copied ? { ...noPass, cells: copied.cells, tasks: copied.tasks } : engine([...slotsFor(budget), ...rhythmSlots(false)], need)
  // Overtime pass: the filling that did not fit, and the prep still owed for this pass's and the first pass's fills.
  const rest = first.overflow.filter(o => o.step === 'filling_casing' && o.soKey).map(o => ({ ourSku: o.ourSku, soKey: o.soKey!, target: o.by, units: o.units }))
  const owed = first.overflow.filter(o => o.step !== 'filling_casing').map(o => ({ ourSku: o.ourSku, step: o.step, by: o.by, units: o.units }))
  const second = !copied && (rest.length || owed.length) ? engine([...slotsFor(() => OT_UNLIMITED), ...rhythmSlots(true)], rest, owed) : { cells: [], tasks: [], overflow: [] as EngineOverflow[] }
  const leftover = copied ? [] : second.overflow.length || rest.length || owed.length ? second.overflow : first.overflow
  const onDay = (by: string) => by < dates[0] ? dates[0] : by > dates[dates.length - 1] ? dates[dates.length - 1] : by
  // A fill no slot could take still goes on the plan (below) — and still needs its prep (stickering, batch-coding,
  // grinding…), on or before its day, in the rhythm's prep slots with as much overtime as it takes (Tahsin 2026-10-21:
  // 748 pouches on unassigned fills were missing from the Stickering count). The engine keeps only the steps the
  // product's family has, and no pouch prep for rolls.
  const orphanPrep = leftover.filter(o => o.step === 'filling_casing')
    .flatMap(o => OPTIONAL_STEPS.map(step => ({ ourSku: o.ourSku, step, by: onDay(o.by), units: o.units })))
  const third = orphanPrep.length ? engine([...slotsFor(() => OT_UNLIMITED), ...rhythmSlots(true)], [], orphanPrep) : { cells: [], tasks: [], overflow: [] as EngineOverflow[] }
  const uncoveredRaw = [...leftover, ...third.overflow]
  const unassigned: EngineCell[] = uncoveredRaw.flatMap(o => {
    const c: EngineCell = { ourSku: o.ourSku, step: o.step, date: onDay(o.by), plannedUnits: o.units, assignees: [] }
    return o.step === 'filling_casing' ? [c, { ...c, step: 'dispatch' as Step }] : [c]   // filled → out the same day
  })
  const merged = new Map<string, EngineCell>()
  for (const c of [...first.cells, ...second.cells, ...third.cells, ...unassigned]) {
    const k = hoursKey(c)
    const m = merged.get(k) ?? { ...c, plannedUnits: 0, assignees: [] }
    m.plannedUnits += c.plannedUnits
    for (const a of c.assignees) if (!m.assignees.includes(a)) m.assignees.push(a)
    merged.set(k, m)
  }
  for (const c of merged.values()) if (c.step === 'dispatch') c.assignees = [...(dispatchCrew.get(`${weekdayOf(c.date)}|${prods.get(c.ourSku)?.familyId}`) ?? [])]
  const allCells = [...merged.values()].map(c => ({ ...c, assignees: c.assignees.filter(here(c.date)) }))
  // ---- pouch prep: the Who row only (Tahsin 2026-11-06, stage 4) ----------------------------------------
  // The engine still sizes stickering / batch-coding per product, which keeps each on or before its fill. Here each day's
  // lines of a step become that section's crew: everyone on them (and, from the rhythm, everyone on its prep slots). The
  // per-product counts are left to the Work tab, so no prep lines and no counted task are written. Their hours (the
  // slot's, or the work at the family's rate) still count towards overtime in the preview.
  const prepCrews: { step: 'stickering' | 'batch_coding'; date: string; people: string[]; hours: number }[] = []
  for (const step of POUCH_PREP as ('stickering' | 'batch_coding')[]) {
    const byDay = new Map<string, { people: Set<string>; units: number; personHours: number }>()
    for (const c of allCells) {
      const p = prods.get(c.ourSku)
      if (c.step !== step || !p || !needsPouchPrep(p)) continue
      const d = byDay.get(c.date) ?? { people: new Set<string>(), units: 0, personHours: 0 }
      for (const a of c.assignees) d.people.add(a)
      d.units += c.plannedUnits
      d.personHours += c.plannedUnits / Math.max(1, fam.get(p.familyId)?.rates[step] ?? 500)
      byDay.set(c.date, d)
    }
    for (const date of dates) {
      const d = byDay.get(date), slot = copied?.prepSlots.get(`${date}|${step}`)
      const people = [...new Set([...(d?.people ?? []), ...(slot?.people ?? [])])].filter(here(date))
      if (!people.length) continue
      const hours = slot?.hours ?? (d ? Math.min(24, Math.ceil((d.personHours / Math.max(1, d.people.size)) * 4) / 4) : 0)
      prepCrews.push({ step, date, people, hours })
    }
  }
  const cells = allCells.filter(c => !POUCH_PREP.includes(c.step))
  const write = cells.filter(c => !heldKeys.has(hoursKey(c)))

  // ---- 4. routine tasks ----------------------------------------------------------------------------
  const inWin = new Set(dates)
  // Last week's for days planned from its crews, the rhythm's for the rest. The app's own earlier ones in these days
  // are replaced; one added or edited by hand stays (and is not doubled).
  // A counted task with an actual entered is kept, like a counted line.
  const mine = (t: any) => t.kind === 'routine' && (t.source === 'rhythm' || t.source === 'auto') && t.doneUnits == null
  const have = await PlanTask.find({ orgId, date: { $in: dates } }).select('date task kind source assignees hours doneUnits').lean() as any[]
  const haveKey = new Set(have.filter(t => !mine(t)).map(t => `${t.date}|${t.task}`))
  const prepNames = new Set<string>(Object.values(POUCH_PREP_TASK))
  const tasks: { date: string; task: string; assignees: string[]; hours: number; units?: number }[] = [
    // Last week's app-made Stickering / Batch-coding tasks are not copied: this week's are worked out from this week's fills.
    ...lastTasks.filter(t => !(prepNames.has(t.task) && t.source)).map(t => ({ date: shiftDate(t.date, 7), task: t.task as string, assignees: ((t.assignees ?? []) as string[]), hours: t.hours ?? 0 }))
      .filter(t => !fromRhythm.includes(t.date)),
    ...first.tasks,
  ].filter(t => inWin.has(t.date) && !haveKey.has(`${t.date}|${t.task}`))
    .map(t => ({ ...t, assignees: t.assignees.filter(here(t.date)) }))

  // ---- what it costs: hours against each person's day ---------------------------------------------
  const keptCells = held.map((c: any) => ({ ourSku: c.ourSku, step: c.step, date: c.date, plannedUnits: c.plannedUnits ?? 0, assignees: c.assignees ?? [], shares: c.shares ?? [] }))
  const after = planHours(dates, [...keptCells, ...write].filter(c => c.step !== 'dispatch'), engineProducts, cfg.families, cfg.settings, rhythm)
  const keptTasks = have.filter(t => !mine(t))
  for (const t of [...keptTasks, ...tasks]) {
    const i = dates.indexOf(t.date)
    if (i < 0 || !t.hours) continue
    for (const a of t.assignees ?? []) { const row = after.people.get(a) ?? dates.map(() => 0); row[i] += t.hours; after.people.set(a, row) }
  }
  const ot: LikeOt[] = [], offDay: LikeResult['offDay'] = []
  for (const c of prepCrews) {
    const i = dates.indexOf(c.date)
    if (i < 0 || !c.hours) continue
    for (const a of c.people) { const row = after.people.get(a) ?? dates.map(() => 0); row[i] += c.hours; after.people.set(a, row) }
  }
  for (const [a, row] of after.people) dates.forEach((d, i) => {
    const h = row[i], c = cap(a, d)
    if (h <= 0.05) return
    if (c === 0) offDay.push({ person: a, date: d, hours: round1(h) })
    else if (h > c + 0.05) ot.push({ person: a, date: d, hours: round1(h - c), cap: c })
  })
  const so = new Map(rows.flatMap(r => r.sos.map(s => [s.key, s] as const)))
  // One line per product, step and day (an order's lines were each their own).
  const unc = new Map<string, LikeUncovered>()
  for (const o of uncoveredRaw) {
    if (POUCH_PREP.includes(o.step)) continue   // counted on the Work tab; Plan the week sets only its Who row
    const k = `${o.ourSku}|${o.step}|${o.by}`
    const u = unc.get(k) ?? { ourSku: o.ourSku, displayName: prods.get(o.ourSku)?.displayName ?? o.ourSku, packSizeGrams: prods.get(o.ourSku)?.packSizeGrams ?? null, step: o.step, units: 0, by: o.by, on: onDay(o.by), brand: o.soKey ? so.get(o.soKey)?.brand ?? null : null }
    u.units += o.units
    unc.set(k, u)
  }
  const uncovered = [...unc.values()].sort((a, b) => a.by.localeCompare(b.by) || b.units - a.units)
  // At risk: per product, this week's orders (already netted for hand-planned and earlier filling) against the filling
  // this plan writes on or before each date.
  const atRisk: LikeResult['atRisk'] = []
  const lastDay = dates[dates.length - 1]
  for (const sku of new Set(need.map(d => d.ourSku))) {
    const mine = need.filter(d => d.ourSku === sku && (d.overdue || d.target <= lastDay))
    if (!mine.length) continue
    const targets = mine.map(d => ({ key: d.soKey, date: d.overdue ? dates[0] : d.target, units: d.units }))
    const fills = write.filter(c => c.ourSku === sku && c.step === 'filling_casing').map(c => ({ date: c.date, plannedUnits: c.plannedUnits, doneUnits: null }))
    const cover = stepCoverage('filling_casing', targets, fills, dates[0], { from: null, alreadyDispatched: 0 })
    for (const c of cover) if (c.short > 0) {
      const sd = so.get(c.key)
      atRisk.push({ ourSku: sku, displayName: prods.get(sku)?.displayName ?? sku, brand: sd?.brand ?? '', poNumbers: sd?.poNumbers ?? [], due: c.date, short: c.short })
    }
  }
  atRisk.sort((a, b) => a.due.localeCompare(b.due) || b.short - a.short)

  const result: LikeResult = { from: last[0], to: last[6], days: dates.length, cells: write.length, tasks: tasks.length, kept: cells.length - write.length, crews: crews.size, prepCrews: prepCrews.length, fromRhythm,
    ot: ot.sort((x, y) => x.date.localeCompare(y.date) || y.hours - x.hours), offDay: offDay.sort((x, y) => x.date.localeCompare(y.date)), uncovered, atRisk }
  if (dryRun) return result

  await PlanCell.deleteMany({ orgId, date: { $in: dates }, source: { $in: ['rhythm', 'auto'] }, doneUnits: null })
  if (write.length) await PlanCell.bulkWrite(write.map(c => ({
    updateOne: {
      filter: { orgId, ourSku: c.ourSku, step: c.step, date: c.date },
      update: { $set: { plannedUnits: c.plannedUnits, assignees: c.assignees, doneUnits: null, source: from === 'rhythm' ? 'rhythm' : 'auto', updatedBy: uid } },
      upsert: true,
    },
  })), { ordered: false })
  await PlanTask.deleteMany({ orgId, date: { $in: dates }, kind: 'routine', source: { $in: ['rhythm', 'auto'] }, doneUnits: null })
  if (tasks.length) await PlanTask.insertMany(tasks.map(t => ({ orgId, date: t.date, kind: 'routine', task: t.task, assignees: t.assignees, hours: t.hours, units: t.units ?? null, source: from === 'rhythm' ? 'rhythm' : 'auto', updatedBy: uid })))
  // Stickering / Batch-coding crews: replaces the app's own earlier ones (one it set that is now empty is cleared); a crew
  // a person set is kept.
  const src = from === 'rhythm' ? 'rhythm' : 'auto'
  const crewRows = await PlanCrew.find({ orgId, sectionKey: { $in: ['stickering', 'batch_coding'] }, date: { $in: dates } }).select('sectionKey date source').lean() as any[]
  for (const step of POUCH_PREP as ('stickering' | 'batch_coding')[]) {
    const byHand = new Set(crewRows.filter(r => r.sectionKey === step && !r.source).map(r => r.date))
    const earlier = new Set(crewRows.filter(r => r.sectionKey === step && r.source).map(r => r.date))
    const days = dates.filter(d => !byHand.has(d)).flatMap(date => {
      const c = prepCrews.find(x => x.step === step && x.date === date)
      return c ? [{ date, assignees: c.people }] : earlier.has(date) ? [{ date, assignees: [] }] : []
    })
    await saveCrews(orgId, uid, step, days, src)
  }
  return result
}

const round1 = (n: number) => Math.round(n * 10) / 10
