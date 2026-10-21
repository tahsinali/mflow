import { weekdayOf, type Step } from './plannerMath'
import { packsPerHour, type EngineProduct } from './plannerRhythm'
import type { FamilyCfg, SettingsCfg } from './plannerConfig'

// How long the plan takes (rhythm plan, decision 11). Pure. For each cell, per day:
//   - hand work: units ÷ rate ÷ people, and each person on it carries that share
//   - FFS filling: machine hours at the roll / pouch rate, and EVERY person on it carries the full run (Tahsin
//     2026-10-17: a 5 h job with 4 people takes 5 h out of each of their days); each switch of product that day
//     adds the changeover to the machine and to each of that day's crew
//   - small-machine filling: that day's spice packs go on the machine up to the daily max and up to the
//     machine hours the rhythm gives it that weekday (no slot = no hour limit), in product order; the rest by hand. Each person the rhythm puts on the machine that weekday (else the
//     first person) carries the full machine hours; the by-hand rest is split among the others (else the operators)
// Products in no family have no rates, so they add no hours.

export interface HoursCell { ourSku: string; step: Step; date: string; plannedUnits: number; assignees: string[]; shares?: { person: string; plannedUnits: number }[] }
export interface HoursSlot { weekday: number; familyId: string | null; step: Step | null; how: 'hand' | 'ffs' | 'small'; assignees: string[]; hours?: number }
// hours: the cell's own (per person for hand work, machine hours for a machine fill); byPerson: each
// assignee's share of it, which is what their day sheet shows.
export interface CellHours { hours: number; machine: 'ffs' | 'small' | null; machineUnits: number; handUnits: number; byPerson: Map<string, number> }
export interface PlanHours {
  cells: Map<string, CellHours>                 // key ourSku|step|date
  people: Map<string, number[]>                 // assignee → hours per date
  ffs: { hours: number[]; runs: number[]; changeovers: number[] }
  small: { hours: number[]; units: number[] }
}

export const hoursKey = (c: { ourSku: string; step: string; date: string }) => `${c.ourSku}|${c.step}|${c.date}`

export function planHours(dates: string[], cells: HoursCell[], products: Map<string, EngineProduct>, families: FamilyCfg[], s: SettingsCfg, slots: HoursSlot[]): PlanHours {
  const fam = new Map(families.map(f => [f.id, f]))
  const out: PlanHours = {
    cells: new Map(), people: new Map(),
    ffs: { hours: dates.map(() => 0), runs: dates.map(() => 0), changeovers: dates.map(() => 0) },
    small: { hours: dates.map(() => 0), units: dates.map(() => 0) },
  }
  const add = (who: string, i: number, h: number) => {
    if (!h) return
    const row = out.people.get(who) ?? dates.map(() => 0)
    row[i] += h
    out.people.set(who, row)
  }
  dates.forEach((date, i) => {
    const today = cells.filter(c => c.date === date && c.plannedUnits > 0)
    const smallLeft = { n: s.small.dailyMax }
    // Machine hours the rhythm gives the small machine today, per family (none in the rhythm = no limit).
    const machineHours = new Map<string, number>()
    for (const x of slots) if (x.weekday === weekdayOf(date) && x.how === 'small' && x.familyId) machineHours.set(x.familyId, (machineHours.get(x.familyId) ?? 0) + (x.hours ?? 0))
    const ffsCrew = new Set<string>()
    const ffsSkus: string[] = []
    // Product order keeps the machine split stable from one load to the next.
    for (const c of [...today].sort((a, b) => a.ourSku.localeCompare(b.ourSku))) {
      const p = products.get(c.ourSku)
      const f = p ? fam.get(p.familyId) : undefined
      if (!p || !f) continue
      if (c.step === 'filling_casing' && f.filling === 'ffs') {
        const rate = packsPerHour('filling_casing', 'ffs', f, p, s)
        const h = rate ? c.plannedUnits / rate : 0
        out.cells.set(hoursKey(c), { hours: h, machine: 'ffs', machineUnits: c.plannedUnits, handUnits: 0, byPerson: new Map(c.assignees.map(a => [a, h])) })
        out.ffs.hours[i] += h
        if (!ffsSkus.includes(c.ourSku)) ffsSkus.push(c.ourSku)
        for (const a of c.assignees) { add(a, i, h); ffsCrew.add(a) }
        continue
      }
      if (c.step === 'filling_casing' && f.filling === 'small') {
        const mRate = packsPerHour('filling_casing', 'small', f, p, s), hRate = f.rates.hand_filling
        const hoursLeft = machineHours.has(f.id) ? machineHours.get(f.id)! : Infinity
        const onMachine = Math.max(0, Math.min(c.plannedUnits, smallLeft.n, mRate ? Math.floor(hoursLeft * mRate + 1e-9) : 0))
        smallLeft.n -= onMachine
        if (machineHours.has(f.id) && mRate) machineHours.set(f.id, hoursLeft - onMachine / mRate)
        const byHand = c.plannedUnits - onMachine
        const mh = mRate ? onMachine / mRate : 0, hh = hRate ? byHand / hRate : 0
        const cell: CellHours = { hours: mh, machine: 'small', machineUnits: onMachine, handUnits: byHand, byPerson: new Map() }
        out.cells.set(hoursKey(c), cell)
        out.small.hours[i] += mh
        out.small.units[i] += onMachine
        const rhythmOps = new Set(slots.filter(x => x.weekday === weekdayOf(date) && x.familyId === f.id && x.how === 'small').flatMap(x => x.assignees))
        let ops = c.assignees.filter(a => rhythmOps.has(a))
        if (!ops.length && c.assignees.length) ops = [c.assignees[0]]
        const hands = c.assignees.filter(a => !ops.includes(a))
        const bump = (a: string, h: number) => { add(a, i, h); cell.byPerson.set(a, (cell.byPerson.get(a) ?? 0) + h) }
        for (const a of ops) bump(a, mh)
        for (const a of (hands.length ? hands : ops)) bump(a, hh / (hands.length || ops.length || 1))
        continue
      }
      const rate = packsPerHour(c.step, 'hand', f, p, s)
      // Split by person: each carries their own share's hours (cell hours = the longest, for the tile).
      if (c.shares?.length) {
        const by = new Map(c.shares.map(x => [x.person, rate ? x.plannedUnits / rate : 0]))
        out.cells.set(hoursKey(c), { hours: Math.max(0, ...by.values()), machine: null, machineUnits: 0, handUnits: c.plannedUnits, byPerson: by })
        for (const [a, h] of by) add(a, i, h)
        continue
      }
      const each = rate ? c.plannedUnits / rate / Math.max(1, c.assignees.length) : 0
      out.cells.set(hoursKey(c), { hours: each, machine: null, machineUnits: 0, handUnits: c.plannedUnits, byPerson: new Map(c.assignees.map(a => [a, each])) })
      for (const a of c.assignees) add(a, i, each)
    }
    out.ffs.runs[i] = ffsSkus.length
    out.ffs.changeovers[i] = Math.max(0, ffsSkus.length - 1)
    const co = out.ffs.changeovers[i] * s.ffs.changeoverHours
    out.ffs.hours[i] += co
    for (const a of ffsCrew) add(a, i, co)
  })
  return out
}

// Prep (stickering, batch-coding, grinding, mixing) that does not keep up with planned filling: walking the
// days, the prep planned on or before each filling day must cover the filling up to that day. Rolls need no
// pouch prep. One line per product + step, at the first filling day it falls short.
export interface PrepShort { ourSku: string; step: Step; units: number; by: string }
export function prepShortfalls(dates: string[], today: string, cells: HoursCell[], products: Map<string, EngineProduct>, families: FamilyCfg[]): PrepShort[] {
  const fam = new Map(families.map(f => [f.id, f]))
  const out: PrepShort[] = []
  const days = dates.filter(d => d >= today)
  for (const p of products.values()) {
    const f = fam.get(p.familyId)
    if (!f) continue
    for (const step of f.steps as Step[]) {
      // Pouch prep is one task a day for all products (Tahsin 2026-10-21), so there is no per-product line to keep up.
      if (step === 'stickering' || step === 'batch_coding') continue
      let fill = 0, prep = 0
      for (const d of days) {
        prep += cells.filter(c => c.ourSku === p.ourSku && c.step === step && c.date === d).reduce((a, c) => a + c.plannedUnits, 0)
        fill += cells.filter(c => c.ourSku === p.ourSku && c.step === 'filling_casing' && c.date === d).reduce((a, c) => a + c.plannedUnits, 0)
        if (fill > prep) { out.push({ ourSku: p.ourSku, step, units: fill - prep, by: d }); break }
      }
    }
  }
  return out
}
