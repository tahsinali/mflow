import type { DispatchRow } from './dispatchView'
import type { FamilyLite, PlannerResponse, PlannerRow, Step } from './types'

// The Work tab's numbers (Tahsin 2026-11-06), worked out from the planner grid. No React here. Sections run in work order.
export interface WorkTarget { ourSku: string; step: Step; units: number }
export interface SectionDef { key: string; name: string; step: Step; filling?: FamilyLite['filling'] }
export const SECTIONS: SectionDef[] = [
  { key: 'stickering', name: 'Stickering', step: 'stickering' },
  { key: 'batch_coding', name: 'Batch-coding', step: 'batch_coding' },
  { key: 'grinding', name: 'Grinding', step: 'grinding' },
  { key: 'mixing', name: 'Mixing', step: 'mixing' },
  { key: 'making', name: 'Making', step: 'making' },
  { key: 'ffs', name: 'Filling, FFS machine', step: 'filling_casing', filling: 'ffs' },
  { key: 'small', name: 'Filling, small machine', step: 'filling_casing', filling: 'small' },
  { key: 'hand', name: 'Filling, by hand', step: 'filling_casing', filling: 'hand' },
]

// auto: filling the app placed behind a dispatch, not changed by hand since (it moves with the dispatch).
export interface WorkDay { date: string; planned: number; done: number | null; split: boolean; hours: number; auto: boolean }
export interface WorkRow {
  key: string; section: string; ourSku: string; familyId: string | null; name: string; packSizeGrams: number | null; step: Step
  needed: number; poQty: number; targetEdited: boolean; canEditTarget: boolean
  left: number; late: boolean; days: WorkDay[]; channels: string[]
  // The totals columns (Tahsin 2026-11-20), on open POs so they never change with the scroll, like Dispatch's:
  // ordered = Needed (shipped + still owed on open POs), dispatched = shipped on them, planned / completed = every plan
  // and done count since the oldest open PO came in (the server's; the loaded days' when it sent none).
  // remaining = still to make: ordered less completed. `needed` / `left` stay what is still to plan (Put all here, =).
  ordered: number; planned: number; completed: number; dispatched: number; remaining: number
}

// Stickering and batch-coding don't apply to rolls, or to Sharbati 5 kg (backend plannerMath.needsPouchPrep).
const pouchPrep = (s: Step) => s === 'stickering' || s === 'batch_coding'
const needsPouchPrep = (r: PlannerRow) => !r.onRolls && !r.ourSku.endsWith('~roll') && !(/sharbati/i.test(r.displayName) && r.packSizeGrams === 5000)

const planOf = (r: PlannerRow | undefined, step: Step, date: string) => r?.steps.find(s => s.step === step)?.cells.find(c => c.date === date)

/** One product's line for a step. Anything already shipped must have been done, so it counts towards the step. */
export function workRow(sec: SectionDef, r: PlannerRow, d: DispatchRow | undefined, dates: string[], target: number | undefined, mode: 'plan' | 'actual', today: string, sinceOpen?: { planned: number; done: number }): WorkRow {
  const days: WorkDay[] = dates.map(date => {
    const c = planOf(r, sec.step, date)
    return { date, planned: c?.plannedUnits ?? 0, done: c?.doneUnits ?? null, split: !!c?.shares?.length, hours: c?.hours ?? 0, auto: !!c?.bySystem && !c.fromRhythm && sec.step === 'filling_casing' }
  })
  const poQty = d?.ordered ?? 0
  const prep = pouchPrep(sec.step)
  const needed = prep ? target ?? poQty : d?.planned ?? dates.reduce((a, x) => a + (planOf(r, 'dispatch', x)?.plannedUnits ?? 0), 0)
  // Stickering and batch-coding are counted against the whole order, so everything it has shipped was done. Other steps
  // are counted against this week's dispatch plan, which already leaves out what shipped earlier: only what left on a day
  // in the window counts, or an earlier shipment is taken off twice (Sprouted Ragi 2026-11-09: 80 to go, Left said 60).
  const shipped = prep ? d?.shipped ?? 0 : dates.reduce((a, x) => { const c = planOf(r, 'dispatch', x); return a + (c?.shipped ? c.doneUnits ?? 0 : 0) }, 0)
  const ordered = d?.ordered ?? 0, dispatched = d?.shipped ?? 0
  const planned = sinceOpen?.planned ?? days.reduce((a, x) => a + x.planned, 0), completed = sinceOpen?.done ?? days.reduce((a, x) => a + (x.done ?? 0), 0)
  const covered = days.reduce((a, x) => a + (mode === 'actual' ? x.done ?? 0 : x.planned), 0)
  // Too late: enough is placed overall, but by today or a later day it is behind the work that depends on it. Filling
  // answers to dispatch, every other step to filling. Days gone by are locked, so a miss there can't be fixed and isn't
  // flagged (Tahsin 2026-11-07); Left and Dispatch's Missed show those. Not enough placed at all is simply what's left.
  const after = sec.step === 'filling_casing' ? 'dispatch' : 'filling_casing'
  let mine = 0, later = 0, late = false
  for (const date of dates) {
    mine += planOf(r, sec.step, date)?.plannedUnits ?? 0
    later += planOf(r, after, date)?.plannedUnits ?? 0
    if (date >= today && mine < later && mine < needed) late = true
  }
  if (mine < Math.min(later, needed)) late = false
  return {
    key: `${sec.key}|${r.ourSku}`, section: sec.key, ourSku: r.ourSku, familyId: r.familyId, name: r.displayName, packSizeGrams: r.packSizeGrams, step: sec.step,
    needed, poQty, targetEdited: target != null, canEditTarget: prep,
    left: Math.max(0, needed - Math.max(covered, shipped)), late: late && mode === 'plan', days,
    channels: d?.orders.map(o => o.channelKey) ?? [], ordered, planned, completed, dispatched, remaining: Math.max(0, ordered - completed),
  }
}

export interface WorkSection { def: SectionDef; rows: WorkRow[] }
export type SinceOpen = Map<string, Partial<Record<string, { planned: number; done: number }>>>
export function workSections(data: PlannerResponse, dispatch: DispatchRow[], targets: WorkTarget[], mode: 'plan' | 'actual', sinceOpen?: SinceOpen): WorkSection[] {
  const fam = new Map(data.families.map(f => [f.id, f]))
  const dOf = new Map(dispatch.map(x => [x.ourSku, x]))
  const tOf = new Map(targets.map(t => [`${t.ourSku}|${t.step}`, t.units]))
  return SECTIONS.map(def => {
    const rows = data.products
      .filter(r => r.inCatalog && r.steps.some(s => s.step === def.step && s.on))
      .filter(r => !pouchPrep(def.step) || needsPouchPrep(r))
      .filter(r => !def.filling || (r.familyId ? fam.get(r.familyId)?.filling ?? 'hand' : 'hand') === def.filling)
      .map(r => workRow(def, r, dOf.get(r.ourSku), data.dates, tOf.get(`${r.ourSku}|${def.step}`), mode, data.today, sinceOpen ? sinceOpen.get(r.ourSku)?.[def.step] ?? { planned: 0, done: 0 } : undefined))
      .filter(w => w.needed > 0 || w.ordered > 0 || w.days.some(x => x.planned > 0 || x.done != null))
      .sort((a, b) => a.name.localeCompare(b.name) || (a.packSizeGrams ?? 0) - (b.packSizeGrams ?? 0))
    return { def, rows }
  }).filter(s => s.rows.length > 0)
}

/** A product whose work doesn't yet cover what's needed, or is planned too late. Drives Dispatch's "work not covered" tag. */
export function uncoveredSkus(sections: WorkSection[]): Set<string> {
  return new Set(sections.flatMap(s => s.rows).filter(r => r.left > 0 || r.late).map(r => r.ourSku))
}

/** "Put all here": what each row still needs added to one day. Rows with nothing left, or split by person, are skipped. */
export function putAllPatches(rows: WorkRow[], date: string): { ourSku: string; step: Step; date: string; plannedUnits: number }[] {
  return rows.flatMap(r => {
    const day = r.days.find(d => d.date === date)
    if (r.left <= 0 || !day || day.split) return []
    return [{ ourSku: r.ourSku, step: r.step, date, plannedUnits: day.planned + r.left }]
  })
}

/** Pasted text: lines go down the rows from here, tabs go across the days. Commas and sums are understood; empty is 0. */
export function parsePaste(text: string): number[][] {
  return text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map(line => line.split('\t').map(v => {
    const n = v.replace(/,/g, '').split('+').reduce((a, p) => a + (Number(p.trim()) || 0), 0)
    return Math.max(0, Math.round(n))
  }))
}

/**
 * The hours row: how long a section's planned work takes each day. The machines use the plan's machine hours (FFS with
 * its changeovers); hand work adds up each product's hours for the people on it (the server's units ÷ speed ÷ people,
 * as if one person when nobody is named yet). Counts every product in the section, whatever the filters show.
 */
export function sectionHours(sec: WorkSection, data: PlannerResponse): number[] {
  if (sec.def.key === 'ffs') return data.dates.map((_, i) => data.hours.ffs.hours[i] ?? 0)
  if (sec.def.key === 'small') return data.dates.map((_, i) => data.hours.small.hours[i] ?? 0)
  return data.dates.map((_, i) => sec.rows.reduce((a, r) => a + (r.days[i]?.hours ?? 0), 0))
}

export interface CrewRow { section: string; date: string; assignees: string[] }
/** Each section's crew per window day ([] = nobody yet). */
export function crewGrid(crews: CrewRow[], dates: string[]): Map<string, string[][]> {
  const out = new Map<string, string[][]>()
  for (const c of crews) {
    const i = dates.indexOf(c.date)
    if (i < 0) continue
    const row = out.get(c.section) ?? dates.map(() => [])
    row[i] = c.assignees
    out.set(c.section, row)
  }
  return out
}

// ---- Printed sheets for the floor (2026-11-19) ----------------------------------------------------------------------
// What a crew is handed: per section, the products with work that day, the count, a box for the count done, and what
// the work is for. Rows keep the screen's order, so the counts can be typed back in Actual line by line.
export interface PrintLine { key: string; name: string; units: number; note: string }
export interface PrintBlock { key: string; name: string; date: string; crew: string[]; lines: PrintLine[]; total: number; hours: number }

/** What a line's work is for: the next day the product ships, from this day on, and the channels of the orders owed by
 *  then (the earliest one when none is due by then). '' when nothing is planned to ship and nothing is owed. */
export function forNote(d: DispatchRow | undefined, date: string, fmt: (date: string) => string): string {
  if (!d) return ''
  const ship = [...(d.ahead ?? []), ...d.days.map(x => ({ date: x.date, units: x.planned }))]
    .filter(x => x.date >= date && x.units > 0).map(x => x.date).sort()[0] ?? null
  const owed = d.orders.filter(o => o.owed > 0).sort((a, b) => a.target.localeCompare(b.target))
  const due = ship ? owed.filter(o => o.target <= ship) : []
  const names = [...new Set((due.length ? due : owed.slice(0, 1)).map(o => o.channel))]
  const who = names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ')
  return [ship ? `ships ${fmt(ship)}` : '', who].filter(Boolean).join(' · ')
}

/** One block per section with work on `date`. */
export function printDay(sections: WorkSection[], date: string, dates: string[], ctx: {
  crewOf: Map<string, string[][]>; hoursOf: Map<string, number[]>; dispatchOf: (sku: string) => DispatchRow | undefined
  nameOf: (id: string) => string; fmt: (date: string) => string; label: (r: WorkRow) => string
}): PrintBlock[] {
  const i = dates.indexOf(date)
  if (i < 0) return []
  return sections.map(s => {
    const lines = s.rows.filter(r => r.days[i].planned > 0)
      .map(r => ({ key: r.key, name: ctx.label(r), units: r.days[i].planned, note: forNote(ctx.dispatchOf(r.ourSku), date, ctx.fmt) }))
    return { key: s.def.key, name: s.def.name, date, crew: (ctx.crewOf.get(s.def.key)?.[i] ?? []).map(ctx.nameOf), lines,
      total: lines.reduce((a, l) => a + l.units, 0), hours: ctx.hoursOf.get(s.def.key)?.[i] ?? 0 }
  }).filter(b => b.lines.length > 0)
}

/** A Work row's order-based numbers for the ticked channels only (Tahsin 2026-11-20, as the Dispatch tab's Channel filter):
 *  Needed = ordered and Dispatched = shipped on the chosen clients' open orders. Completed belongs to the product (one
 *  pouch serves every order), so it is shared out to its open orders earliest-due first and Remaining is what is left on
 *  the chosen ones. Planned and Completed stay whole-product. No channels ticked = the row as it is. */
export function scopeToChannels(row: WorkRow, orders: { channelKey: string; target: string; ordered: number; shipped: number; open?: boolean }[], channels: string[]): WorkRow {
  if (!channels.length) return row
  const open = orders.filter(o => o.open !== false).sort((a, b) => a.target.localeCompare(b.target))
  let left = row.completed, ordered = 0, dispatched = 0, remaining = 0
  for (const o of open) {
    const done = Math.min(left, o.ordered)
    left -= done
    if (!channels.includes(o.channelKey)) continue
    ordered += o.ordered; dispatched += o.shipped; remaining += o.ordered - done
  }
  return { ...row, ordered, dispatched, remaining }
}
