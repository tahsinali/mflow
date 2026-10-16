import { weekdayOf, type Step } from './plannerMath'
import { packsPerHour, type EngineProduct } from './plannerRhythm'
import type { FamilyCfg, SettingsCfg } from './plannerConfig'

// How long the plan takes (rhythm plan, decision 11). Pure. For each cell, per day:
//   - hand work: units ÷ rate ÷ people, and each person on it carries that share
//   - FFS filling: machine hours at the roll / pouch rate; everyone on it tends the machine that long; each
//     switch of product that day adds the changeover (to the machine and to its crew)
//   - small-machine filling: that day's spice packs go on the machine up to the daily max (in product order),
//     the rest by hand. Machine hours go to the people the rhythm puts on the machine that weekday (else the
//     first person); hand hours are shared by the others (else by the operators)
// Products in no family have no rates, so they add no hours.

export interface HoursCell { ourSku: string; step: Step; date: string; plannedUnits: number; assignees: string[] }
export interface HoursSlot { weekday: number; familyId: string | null; step: Step | null; how: 'hand' | 'ffs' | 'small'; assignees: string[] }
export interface CellHours { hours: number; machine: 'ffs' | 'small' | null; machineUnits: number; handUnits: number }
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
        out.cells.set(hoursKey(c), { hours: h, machine: 'ffs', machineUnits: c.plannedUnits, handUnits: 0 })
        out.ffs.hours[i] += h
        if (!ffsSkus.includes(c.ourSku)) ffsSkus.push(c.ourSku)
        for (const a of c.assignees) { add(a, i, h); ffsCrew.add(a) }
        continue
      }
      if (c.step === 'filling_casing' && f.filling === 'small') {
        const onMachine = Math.min(c.plannedUnits, Math.max(0, smallLeft.n))
        smallLeft.n -= onMachine
        const byHand = c.plannedUnits - onMachine
        const mRate = packsPerHour('filling_casing', 'small', f, p, s), hRate = f.rates.hand_filling
        const mh = mRate ? onMachine / mRate : 0, hh = hRate ? byHand / hRate : 0
        out.cells.set(hoursKey(c), { hours: mh, machine: 'small', machineUnits: onMachine, handUnits: byHand })
        out.small.hours[i] += mh
        out.small.units[i] += onMachine
        const rhythmOps = new Set(slots.filter(x => x.weekday === weekdayOf(date) && x.familyId === f.id && x.how === 'small').flatMap(x => x.assignees))
        let ops = c.assignees.filter(a => rhythmOps.has(a))
        if (!ops.length && c.assignees.length) ops = [c.assignees[0]]
        const hands = c.assignees.filter(a => !ops.includes(a))
        for (const a of ops) add(a, i, mh)
        for (const a of (hands.length ? hands : ops)) add(a, i, hh / (hands.length || ops.length || 1))
        continue
      }
      const rate = packsPerHour(c.step, 'hand', f, p, s)
      const each = rate ? c.plannedUnits / rate / Math.max(1, c.assignees.length) : 0
      out.cells.set(hoursKey(c), { hours: each, machine: null, machineUnits: 0, handUnits: c.plannedUnits })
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
