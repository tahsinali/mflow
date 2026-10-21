import { weekdayOf, POUCH_PREP, needsPouchPrep, type Step } from './plannerMath'
import { ALL_FAMILIES, type EngineCell, type EngineDemand, type EngineProduct, type EngineSlot, type EngineTask } from './plannerRhythm'
import type { FamilyCfg } from './plannerConfig'

// Plan the week from the rhythm = COPY it (Tahsin 2026-10-21): "be dumb and copy the rhythm over". Every rhythm slot
// lands on its weekday with its people, hours and pack sizes — no capacity, no fill-ahead, no earliest-slot rule, no
// overtime, no precedence. Quantities: each product's total required this week (open orders due in the window, and
// late ones still open; hand-planned and already-filled units are netted out upstream), split over that product's
// slot days for each step by slot hours × people on it. Whether that lands before each order's date is NOT decided
// here — the grid marks the POs at risk (view.atRiskSos) and a person moves the plan.
// Pure: no I/O; unit-tested in test-planner-copy-rhythm.

export interface CopyResult {
  cells: EngineCell[]
  tasks: EngineTask[]
  prepSlots: Map<string, { hours: number; people: string[] }>   // `${date}|${step}` → the day's pouch-prep slot(s)
}

/** Split a whole number by weights, largest remainder first, so the parts add up exactly. */
export function splitByWeight(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, w) => a + w, 0)
  if (total <= 0 || sum <= 0) return weights.map(() => 0)
  const raw = weights.map(w => (total * w) / sum)
  const out = raw.map(Math.floor)
  let left = total - out.reduce((a, x) => a + x, 0)
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (const { i } of order) { if (left <= 0) break; out[i]++; left-- }
  return out
}

export function copyRhythm(inp: { dates: string[]; products: EngineProduct[]; families: FamilyCfg[]; slots: EngineSlot[]; demand: EngineDemand[] }): CopyResult {
  const last = inp.dates[inp.dates.length - 1]
  const fam = new Map(inp.families.map(f => [f.id, f]))
  const cells = new Map<string, EngineCell>()
  const put = (ourSku: string, step: Step, date: string, units: number, people: string[]) => {
    if (units <= 0) return
    const k = `${ourSku}|${step}|${date}`
    const c = cells.get(k) ?? { ourSku, step, date, plannedUnits: 0, assignees: [] }
    c.plannedUnits += units
    for (const a of people) if (!c.assignees.includes(a)) c.assignees.push(a)
    cells.set(k, c)
  }
  // Each date's work slots (a slot = its weekday's occurrence on that date).
  const occ = inp.dates.flatMap(date => inp.slots.filter(s => s.kind === 'work' && s.weekday === weekdayOf(date)).map(slot => ({ date, slot })))

  // The week's total per product: orders due by the last day, and late ones still open.
  const total = new Map<string, number>()
  for (const d of inp.demand) if (d.overdue || d.target <= last) total.set(d.ourSku, (total.get(d.ourSku) ?? 0) + d.units)

  for (const p of inp.products) {
    const units = total.get(p.ourSku) ?? 0
    const f = fam.get(p.familyId)
    if (!units || !f) continue
    const steps = ['filling_casing', ...f.steps.filter(s => s !== 'filling_casing' && s !== 'dispatch')] as Step[]
    for (const step of steps) {
      if (POUCH_PREP.includes(step) && !needsPouchPrep(p)) continue
      const mine = occ.filter(({ slot }) => slot.step === step
        && (slot.familyId === f.id || (POUCH_PREP.includes(step) && slot.familyId === ALL_FAMILIES))
        && (step !== 'filling_casing' || !slot.packSizes?.length || (p.packSizeGrams != null && slot.packSizes.includes(p.packSizeGrams))))
      const parts = splitByWeight(units, mine.map(({ slot }) => slot.hours * Math.max(1, slot.assignees.length)))
      mine.forEach(({ date, slot }, i) => put(p.ourSku, step, date, parts[i], slot.assignees))
    }
  }
  // Dispatch: each order on its own date (a late one on the first day), nobody assigned — as before.
  for (const d of inp.demand) {
    const date = d.overdue || d.target < inp.dates[0] ? inp.dates[0] : d.target
    if (date <= last) put(d.ourSku, 'dispatch', date, d.units, [])
  }
  // Routine tasks: copied as they are.
  const tasks: EngineTask[] = []
  for (const date of inp.dates) for (const s of inp.slots)
    if (s.kind === 'routine' && s.weekday === weekdayOf(date) && s.task) tasks.push({ date, task: s.task, assignees: [...s.assignees], hours: s.hours })
  // The pouch-prep slots of each day, for the day's one Stickering / Batch-coding task: its hours (the longest slot)
  // and everyone on any of them.
  const prepSlots = new Map<string, { hours: number; people: string[] }>()
  for (const { date, slot } of occ) if (slot.step && POUCH_PREP.includes(slot.step)) {
    const k = `${date}|${slot.step}`
    const x = prepSlots.get(k) ?? { hours: 0, people: [] }
    x.hours = Math.max(x.hours, slot.hours)
    for (const a of slot.assignees) if (!x.people.includes(a)) x.people.push(a)
    prepSlots.set(k, x)
  }
  return { cells: [...cells.values()], tasks, prepSlots }
}
