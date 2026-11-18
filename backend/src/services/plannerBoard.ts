import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import User from '../models/User'
import { attendanceSettings, localDateKey } from './attendance'
import { enrolledWorkers, employedOn, shiftDate } from './attendanceCalendar'
import PlanTask from '../models/PlanTask'
import RhythmSlot from '../models/RhythmSlot'
import { loadPlannerConfig, hrHours, capOn, type FamilyCfg, type TeamCfg } from './plannerConfig'
import { planHours, hoursKey, prepShortfalls } from './plannerHours'
import { STEPS, stepOn, weekdayOf, stepCoverage, atRiskKeys, behindUnits, missingActuals, windowDates, isGuest, guestName, type Step } from './plannerMath'
import { knownGuests, sectionOf } from './plannerCrews'
import PlanCrew, { SECTION_KEYS, type SectionKey } from '../models/PlanCrew'
import { shippedLines, allocateShipped } from './plannerShipped'
import { openDemand, closedDemand, ensurePlannerProducts, catalogKeys, mostCommon, type ProductDemand } from './plannerDemand'

export interface Person { userId: string; name: string }
// hours: per person for hand work, machine hours for a machine fill. A small-machine fill over the daily max
// splits into machineUnits + handUnits. fromRhythm: written by Fill from rhythm and not edited since; bySystem: made
// by the app (rhythm or auto-planned prep) and not edited by hand since.
// shipped: a Dispatch cell whose actual comes from recorded dispatches (challans), not a typed count.
// movedFrom: the plan days (and units) whose dispatch went out on this day instead — the saved plan is still there.
export interface CellDto { date: string; plannedUnits: number; doneUnits: number | null; assignees: string[]; hours: number; machine: 'ffs' | 'small' | null; machineUnits: number; handUnits: number; fromRhythm: boolean; bySystem: boolean; shipped?: boolean; movedFrom?: { date: string; units: number }[]
  shares?: { person: string; plannedUnits: number; doneUnits: number | null }[] }   // split by person: each one's target and count
export interface StepDto { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: CellDto[] }
export interface SoChipDto { key: string; brand: string; soCode: string; poNumbers: string[]; units: number; target: string | null; missed: boolean; shipped?: number; atRisk?: boolean; movedFrom?: string | null; closedShort?: boolean; expired?: boolean }
export interface PlannerRowDto {
  ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null
  requiredUnits: number; requiredKg: number | null; sos: SoChipDto[]; steps: StepDto[]
  closedSos: SoChipDto[]   // orders whose date has passed in this window: shown greyed as "closed", never planned
  shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean
  familyId: string | null; onRolls: boolean
}
// guests = 'name:<Name>' assignees (people not in MFlow) used in the last 60 days, so the picker offers them again.
export interface TaskDto { id: string; date: string; kind: 'routine' | 'order'; task: string; assignees: string[]; hours: number; familyId: string | null; material: 'raw' | 'pack' | null; neededBy: string | null; forStart: string | null; fromRhythm: boolean; bySystem: boolean; done: boolean }
export interface PersonHoursDto { id: string; hours: number[]; cap: number[]; teamId: string | null }
// One order line the plan does not fill by its date (rhythm plan, decision 7).
export interface ShortDto { ourSku: string; displayName: string; familyId: string | null; target: string; units: number; brand: string; poNumbers: string[] }
// Prep that does not keep up with the filling planned after it.
export interface PrepShortDto { ourSku: string; displayName: string; familyId: string | null; step: Step; units: number; by: string }
export interface PlannerResponse {
  today: string; start: string; dates: string[]; people: Person[]; guests: string[]; products: PlannerRowDto[]; lastWeekHasPlan: boolean; workdayHours: number
  // Catalog products with no order and no work this week: not on the grid, but offered when adding work for a person.
  others: PlannerRowDto[]
  families: Pick<FamilyCfg, 'id' | 'name' | 'teamId' | 'filling' | 'steps' | 'buyers'>[]; teams: TeamCfg[]
  buffers: { teamId: string; weekday: number; hours: number }[]; buffer: { teamId: string | null; weekday: number; hours: number }; hasRhythm: boolean
  // Which family steps the rhythm runs on which weekday (familyId 'all' = pouch prep for every family).
  rhythmWork: { weekday: number; familyId: string; step: Step; packSizes: number[] }[]
  hours: { people: PersonHoursDto[]; ffs: { hours: number[]; runs: number[]; changeovers: number[] }; small: { hours: number[]; units: number[]; dailyMax: number } }
  tasks: TaskDto[]; short: ShortDto[]; prepShort: PrepShortDto[]
}
// section: the Work tab section the line is in. share: hand work done by a crew, this person's even share of the crew's
// count — worked out for display only, never stored (Tahsin 2026-11-06); null on a machine, a split line or a crew of one.
export interface DayTask { ourSku: string; displayName: string; step: Step; date: string; plannedUnits: number; doneUnits: number | null; hours: number; with: string[]; section: SectionKey | null; share: number | null }
export interface DayOtherTask { id: string; kind: 'routine' | 'order'; task: string; units: number | null; doneUnits: number | null; hours: number; neededBy: string | null; done: boolean; with: string[] }
// crews: each section the person is on that day, with everyone on it (names).
export interface DaySheetPerson { userId: string; name: string; guest: boolean; tasks: DayTask[]; other: DayOtherTask[]; crews: { section: SectionKey; people: string[] }[] }

export async function plannerToday(orgId: string, now: Date = new Date()) {
  const tz = (await attendanceSettings(orgId)).timezone
  return { tz, today: localDateKey(now, tz) }
}

// Who can be assigned: the employee roster (on the wage register, with a joinedOn), employed on at
// least one of the given dates. Same population payroll and attendance use.
export async function plannerRoster(orgId: string, dates: string[]): Promise<Person[]> {
  const ws = await enrolledWorkers(orgId)
  return ws.filter(w => dates.some(d => employedOn(w, d)))
    .map(w => ({ userId: w.userId, name: w.userName }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

const nameFor = (r: ProductDemand, p: any): string => p?.displayName ?? mostCommon(r.labels) ?? r.ourSku.split(':').pop()!

// Orders and recorded dispatches change on their own pages, never from a planner edit — yet every edit reloads the
// planner, and fetching them is most of its ~2.7 s on the M0 cluster. Kept 30 s per org + window: a plan change
// reloads in a fraction of that; a new PO or dispatch shows within 30 s (Tahsin 2026-10-18: moves took too long).
// Off in tests, which change orders between loads.
const SLOW_TTL_MS = 30_000
const slowCache = new Map<string, { at: number; v: Promise<[ProductDemand[], ProductDemand[], Awaited<ReturnType<typeof shippedLines>>]> }>()
/** Drop an org's cached orders: a PO aggregator move or a PO closed / reopened shows on the next planner load. */
export function forgetPlannerOrders(orgId: string): void {
  for (const key of slowCache.keys()) if (key.startsWith(`${orgId}|`)) slowCache.delete(key)
}
function slowParts(orgId: string, tz: string, now: Date, from: string, to: string, today: string) {
  const load = () => Promise.all([openDemand(orgId, tz, now), closedDemand(orgId, tz, from, to, today), shippedLines(orgId, tz, from, [to, today].sort()[0])])
  if (process.env.VITEST) return load()
  const k = `${orgId}|${from}|${to}|${today}`, hit = slowCache.get(k)
  if (hit && Date.now() - hit.at < SLOW_TTL_MS) return hit.v
  const v = load()
  slowCache.set(k, { at: Date.now(), v })
  v.catch(() => slowCache.delete(k))
  for (const [key, e] of slowCache) if (Date.now() - e.at >= SLOW_TTL_MS) slowCache.delete(key)
  return v
}

export async function buildPlanner(orgId: string, start?: string, now: Date = new Date(), days = 7): Promise<PlannerResponse> {
  const { tz, today } = await plannerToday(orgId, now)
  const from = start ?? today
  const dates = windowDates(from, days)
  const [[open, closed, shipped], catalog] = await Promise.all([slowParts(orgId, tz, now, from, dates[dates.length - 1], today), catalogKeys(orgId)])
  // A product whose only orders this window are past their date still gets its row, for the closed flag
  // and the work already done for it. No open orders = nothing to cover, so it is never short.
  const demand = [...open, ...closed.filter(c => !open.some(o => o.ourSku === c.ourSku)).map(c => ({ ...c, sos: [] }))]
  // An order past its target but still open (its PO not expired) is planned, not "closed": one flag, the red one.
  const openKeys = new Set(open.flatMap(r => r.sos.map(s => s.key)))
  const closedOf = new Map(closed.map(c => [c.ourSku, c.sos.filter(s => !openKeys.has(s.key))]))
  // Every other catalog product, orderless: it can be planned before its PO comes (Tahsin 2026-11-03). It gets a grid
  // row only once it has work this week; until then it is only offered in Add for a person (others).
  const idle: ProductDemand[] = catalog.filter(k => !demand.some(r => r.ourSku === k)).map(k => ({ ourSku: k, inCatalog: true, labels: [], packSizeGrams: null, sos: [] }))
  const products = new Map((await ensurePlannerProducts(orgId, [...demand, ...idle])).map((p: any) => [p.ourSku as string, p]))
  const cfg = await loadPlannerConfig(orgId)
  const fams = new Map(cfg.families.map(f => [f.id, f]))
  const skus = [...products.keys()]
  // Coverage credits past work back to the earliest open SO's arrival, so load from there (or the window start).
  const lowerBound = [from, today, ...demand.flatMap(r => r.sos.map(s => s.receivedOn))].sort()[0]
  const [cells, people, lastWeek, recent, slots, tasks] = await Promise.all([
    skus.length ? PlanCell.find({ orgId, ourSku: { $in: skus }, date: { $gte: lowerBound } }).lean() : Promise.resolve([] as any[]),
    plannerRoster(orgId, dates),
    PlanCell.exists({ orgId, date: { $gte: shiftDate(from, -7), $lt: from } }),
    knownGuests(orgId, today),
    RhythmSlot.find({ orgId }).lean(),
    PlanTask.find({ orgId, date: { $gte: dates[0], $lte: dates[dates.length - 1] } }).sort({ date: 1, createdAt: 1 }).lean(),
  ])
  const guests = recent as string[]

  const engineProducts = new Map([...products.values()].filter((p: any) => p.familyId && fams.has(String(p.familyId)))
    .map((p: any) => [p.ourSku as string, { ourSku: p.ourSku as string, familyId: String(p.familyId), packSizeGrams: p.packSizeGrams ?? null, onRolls: !!p.onRolls }]))
  const hoursSlots = (slots as any[]).map(x => ({ weekday: x.weekday, familyId: x.familyId ?? null, step: x.step ?? null, how: x.how ?? 'hand', assignees: x.assignees ?? [], hours: x.hours }))
  const windowCells = (cells as any[]).filter(c => c.date >= dates[0] && c.date <= dates[dates.length - 1])
    .map(c => ({ ourSku: c.ourSku, step: c.step, date: c.date, plannedUnits: c.plannedUnits ?? 0, assignees: c.assignees ?? [], shares: c.shares ?? [] }))
  const hrs = planHours(dates, windowCells, engineProducts, cfg.families, cfg.settings, hoursSlots)
  for (const t of tasks as any[]) {
    const i = dates.indexOf(t.date)
    if (i < 0 || !t.hours) continue
    for (const a of t.assignees ?? []) { const row = hrs.people.get(a) ?? dates.map(() => 0); row[i] += t.hours; hrs.people.set(a, row) }
  }

  const cellsOf = new Map<string, CellDto[]>()
  for (const c of cells as any[]) {
    const k = `${c.ourSku}|${c.step}`
    const list = cellsOf.get(k) ?? []
    const h = hrs.cells.get(hoursKey(c))
    list.push({ date: c.date, plannedUnits: c.plannedUnits ?? 0, doneUnits: c.doneUnits ?? null, assignees: c.assignees ?? [], ...(c.shares?.length ? { shares: c.shares.map((x: any) => ({ person: x.person, plannedUnits: x.plannedUnits ?? 0, doneUnits: x.doneUnits ?? null })) } : {}),
      hours: h?.hours ?? 0, machine: h?.machine ?? null, machineUnits: h?.machineUnits ?? 0, handUnits: h?.handUnits ?? 0, fromRhythm: c.source === 'rhythm', bySystem: c.source === 'rhythm' || c.source === 'auto' })
    cellsOf.set(k, list)
  }
  // Dispatch follows what actually shipped (recorded dispatches = challans), on screen only — the saved plan keeps
  // its day. Each shipment is matched to the product's planned Dispatch cells (allocateShipped) and that plan moves
  // to the day it shipped: planned Thu, shipped Fri → Fri shows it planned and shipped, "planned Thu"; Thu keeps
  // only what is still to go. More than planned shows on its day, unplanned. A day anything shipped to shows the
  // shipped units as its actual (shipped: true, system icon); a typed count stands only where nothing shipped.
  const isWin = (d: string) => d >= dates[0] && d <= dates[dates.length - 1]
  const shipsOf = new Map<string, { date: string; units: number }[]>()
  for (const s of shipped) shipsOf.set(s.key, [...(shipsOf.get(s.key) ?? []), { date: s.date, units: s.units }])
  // The day each Dispatch cell was made: a shipment can't be a plan made after it went (allocateShipped).
  const madeOn = new Map((cells as any[]).filter(c => c.step === 'dispatch' && c.createdAt).map(c => [`${c.ourSku}|${c.date}`, localDateKey(new Date(c.createdAt), tz)]))
  for (const [sku, ships] of shipsOf) {
    if (!products.has(sku)) continue
    const list = cellsOf.get(`${sku}|dispatch`) ?? []
    const at = (d: string) => {
      let c = list.find(x => x.date === d)
      if (!c) { c = { date: d, plannedUnits: 0, doneUnits: null, assignees: [], hours: 0, machine: null, machineUnits: 0, handUnits: 0, fromRhythm: false, bySystem: false }; list.push(c) }
      return c
    }
    for (const m of allocateShipped(list.filter(c => isWin(c.date)).map(c => ({ ...c, madeOn: madeOn.get(`${sku}|${c.date}`) ?? null })), ships)) {
      const to = at(m.to)
      if (!to.shipped) { to.shipped = true; to.doneUnits = 0 }
      to.doneUnits = (to.doneUnits ?? 0) + m.units
      if (m.from && m.from !== m.to) {
        const from = at(m.from)
        from.plannedUnits -= m.units
        to.plannedUnits += m.units
        const mf = to.movedFrom ?? []
        const x = mf.find(y => y.date === m.from)
        if (x) x.units += m.units; else mf.push({ date: m.from, units: m.units })
        to.movedFrom = mf.sort((a, b) => a.date.localeCompare(b.date))
      }
    }
    // A plan day emptied by the move, with nothing else on it, goes.
    cellsOf.set(`${sku}|dispatch`, list.filter(c => c.plannedUnits > 0 || c.doneUnits != null || c.assignees.length))
  }
  for (const list of cellsOf.values()) list.sort((a, b) => a.date.localeCompare(b.date))
  const inWindow = (c: CellDto) => c.date >= dates[0] && c.date <= dates[dates.length - 1]

  const allRows: PlannerRowDto[] = [...demand, ...idle].map(r => {
    const p = products.get(r.ourSku)
    const packSizeGrams: number | null = p?.packSizeGrams ?? r.packSizeGrams
    const requiredUnits = r.sos.reduce((a, s) => a + s.remainingUnits, 0)
    const targets = r.sos.map(s => ({ key: s.key, date: s.target, units: s.remainingUnits }))
    const credit = { from: r.sos.map(s => s.receivedOn).sort()[0] ?? null, alreadyDispatched: r.sos.reduce((a, s) => a + s.dispatchedUnits, 0) }
    const steps = STEPS.map(step => {
      const on = r.inCatalog && stepOn(step, p ?? { ourSku: r.ourSku }, p?.familyId ? fams.get(String(p.familyId)) ?? null : null)
      const all = cellsOf.get(`${r.ourSku}|${step}`) ?? []
      return {
        step, on, all,
        // Dispatch in a family is a routine task, not something the rhythm plans per product: never 'short'.
        short: on && !(step === 'dispatch' && fams.has(String(p?.familyId))) && stepCoverage(step, targets, all, today, credit).some(c => c.short > 0),
        behindUnits: on ? behindUnits(all, today) : 0,
        missingActuals: on ? missingActuals(all, today).length : 0,
      }
    })
    const dated = r.sos.map(s => s.target).filter((t): t is string => !!t).sort()
    const fillOn = steps.find(s => s.step === 'filling_casing')?.on
    const risky = fillOn ? atRiskKeys(targets, cellsOf.get(`${r.ourSku}|filling_casing`) ?? [], today, credit) : new Set<string>()
    return {
      ourSku: r.ourSku, displayName: nameFor(r, p), inCatalog: r.inCatalog, packSizeGrams, requiredUnits,
      requiredKg: packSizeGrams ? Math.round(requiredUnits * packSizeGrams / 100) / 10 : null,
      sos: r.sos.map(s => ({ key: s.key, brand: s.brand, soCode: s.soCode, poNumbers: s.poNumbers, units: s.remainingUnits, target: s.target, missed: !!s.target && s.target < today, atRisk: risky.has(s.key), movedFrom: s.movedFrom ?? null })),
      closedSos: (closedOf.get(r.ourSku) ?? []).map(s => ({ key: s.key, brand: s.brand, soCode: s.soCode, poNumbers: s.poNumbers, units: s.orderedUnits, shipped: s.dispatchedUnits, target: s.target, missed: false, ...(s.closed && s.dispatchedUnits < s.orderedUnits ? { closedShort: true } : {}), ...(s.expired ? { expired: true } : {}) })),
      steps: steps.map(({ all, ...s }) => ({ ...s, cells: all.filter(inWindow) })),
      shortSteps: steps.filter(s => s.short).map(s => s.step),
      firstTarget: dated[0] ?? null, lastTarget: dated[dated.length - 1] ?? null,
      behind: steps.some(s => s.on && (s.behindUnits > 0 || s.missingActuals > 0)),
      familyId: p?.familyId && fams.has(String(p.familyId)) ? String(p.familyId) : null, onRolls: !!p?.onRolls,
    }
  })
  const idleSkus = new Set(idle.map(r => r.ourSku))
  const busy = (r: PlannerRowDto) => !idleSkus.has(r.ourSku) || r.steps.some(s => s.cells.length > 0)
  const rows = allRows.filter(busy).sort((a, b) => b.requiredUnits - a.requiredUnits || a.displayName.localeCompare(b.displayName))
  const others = allRows.filter(r => !busy(r) && r.steps.some(s => s.on)).sort((a, b) => a.displayName.localeCompare(b.displayName))

  // Filling short of an order's date, per order line (cumulative shortfall, attributed to the order it first hits).
  const short: ShortDto[] = []
  for (const r of demand) {
    const row = rows.find(x => x.ourSku === r.ourSku)
    if (!row?.inCatalog) continue
    const p = products.get(r.ourSku)
    const credit = { from: r.sos.map(s => s.receivedOn).sort()[0] ?? null, alreadyDispatched: r.sos.reduce((a, s) => a + s.dispatchedUnits, 0) }
    const checks = stepCoverage('filling_casing', r.sos.map(s => ({ key: s.key, date: s.target, units: s.remainingUnits })), cellsOf.get(`${r.ourSku}|filling_casing`) ?? [], today, credit)
    let prev = 0
    for (const c of checks) {
      const units = Math.max(0, c.short - prev)
      prev = Math.max(prev, c.short)
      if (!units) continue
      const so = r.sos.find(s => s.key === c.key)!
      short.push({ ourSku: r.ourSku, displayName: row.displayName, familyId: row.familyId, target: c.date, units, brand: so.brand, poNumbers: so.poNumbers })
    }
    void p
  }

  // Hours per person: everyone with planned work or on a team, against their team's day (8 h if on none).
  const teamOf = (id: string) => cfg.teams.find(t => t.members.includes(id)) ?? null
  const ids = [...new Set([...hrs.people.keys(), ...cfg.teams.flatMap(t => t.members)])]
  const [hr, ws] = await Promise.all([hrHours(orgId, dates), enrolledWorkers(orgId)])
  const wOf = new Map(ws.map(w => [w.userId, w]))
  const employed = (u: string, d: string) => { const w = wOf.get(u); return !w || employedOn(w, d) }
  const hoursPeople = ids.map(id => {
    const t = teamOf(id)
    return { id, teamId: t?.id ?? null, hours: hrs.people.get(id) ?? dates.map(() => 0), cap: dates.map(d => capOn(id, d, hr, cfg.teams, employed)) }
  })

  return {
    today, start: from, dates, people, guests, products: rows, others, lastWeekHasPlan: !!lastWeek, workdayHours: cfg.settings.workdayHours,
    families: cfg.families.map(f => ({ id: f.id, name: f.name, teamId: f.teamId, filling: f.filling, steps: f.steps, buyers: f.buyers })),
    teams: cfg.teams, buffers: cfg.teams.filter(t => t.buffer).map(t => ({ teamId: t.id, ...t.buffer! })),
    // Old single-buffer shape, only so a page loaded before this deploy keeps working until it reloads.
    buffer: (b => (b ? { teamId: b.id, ...b.buffer! } : { teamId: null, weekday: 2, hours: 0 }))(cfg.teams.find(t => t.buffer)),
    hasRhythm: (slots as any[]).length > 0,
    rhythmWork: (slots as any[]).filter(x => x.kind === 'work' && x.familyId && x.step).map(x => ({ weekday: x.weekday, familyId: String(x.familyId), step: x.step, packSizes: x.packSizes ?? [] })),
    hours: { people: hoursPeople, ffs: hrs.ffs, small: { ...hrs.small, dailyMax: cfg.settings.small.dailyMax } },
    tasks: (tasks as any[]).map(t => ({ id: String(t._id), date: t.date, kind: t.kind, task: t.task, assignees: t.assignees ?? [], hours: t.hours ?? 0, familyId: t.familyId ?? null, material: t.material ?? null, neededBy: t.neededBy ?? null, forStart: t.forStart ?? null, units: t.units ?? null, doneUnits: t.doneUnits ?? null, fromRhythm: t.source === 'rhythm', bySystem: t.source === 'rhythm' || t.source === 'auto', done: !!t.done })),
    short,
    prepShort: prepShortfalls(dates, today, windowCells, engineProducts, cfg.families).map(x => ({ ...x, displayName: rows.find(r => r.ourSku === x.ourSku)?.displayName ?? x.ourSku, familyId: engineProducts.get(x.ourSku)?.familyId ?? null })),
  }
}

// One card per person for a date: their product tasks (with estimated hours) and their other tasks (routine,
// material orders). Everyone on the roster appears (on screen); onlyUid = a worker's own sheet.
export async function buildDaySheet(orgId: string, date: string, onlyUid?: string): Promise<{ date: string; people: DaySheetPerson[] }> {
  const who = onlyUid ? { assignees: onlyUid } : { 'assignees.0': { $exists: true } }
  const [cells, tasks, roster, cfg, slots, crewRows] = await Promise.all([
    PlanCell.find({ orgId, date, ...who }).lean() as Promise<any[]>,
    PlanTask.find({ orgId, date, ...who }).sort({ createdAt: 1 }).lean() as Promise<any[]>,
    plannerRoster(orgId, [date]),
    loadPlannerConfig(orgId),
    RhythmSlot.find({ orgId, weekday: weekdayOf(date) }).lean(),
    PlanCrew.find({ orgId, date }).select('sectionKey assignees').lean() as Promise<any[]>,
  ])
  const names = new Map(roster.map(p => [p.userId, p.name]))
  const everyone = [...cells, ...tasks].flatMap(c => c.assignees as string[])
  const unknown = [...new Set(everyone)].filter(u => !names.has(u) && !isGuest(u))
  // Hours need every cell of the day (the small machine's daily max is shared), not just this person's.
  const [extra, prods, dayCells] = await Promise.all([
    unknown.length ? User.find({ orgId, firebaseUid: { $in: unknown } }).select('firebaseUid displayName').lean() : Promise.resolve([] as any[]),
    PlannerProduct.find({ orgId }).select('ourSku displayName familyId packSizeGrams onRolls').lean(),
    onlyUid ? PlanCell.find({ orgId, date }).lean() as Promise<any[]> : Promise.resolve(cells),
  ])
  for (const u of extra as any[]) names.set(u.firebaseUid, u.displayName)
  const label = new Map((prods as any[]).map(p => [p.ourSku, p.displayName]))
  const nm = (u: string) => (isGuest(u) ? guestName(u) : names.get(u) ?? 'Former employee')
  const fams = new Set(cfg.families.map(f => f.id))
  const engineProducts = new Map((prods as any[]).filter(p => p.familyId && fams.has(String(p.familyId)))
    .map(p => [p.ourSku as string, { ourSku: p.ourSku as string, familyId: String(p.familyId), packSizeGrams: p.packSizeGrams ?? null, onRolls: !!p.onRolls }]))
  const hrs = planHours([date], (dayCells as any[]).map(c => ({ ourSku: c.ourSku, step: c.step, date: c.date, plannedUnits: c.plannedUnits ?? 0, assignees: c.assignees ?? [], shares: c.shares ?? [] })),
    engineProducts, cfg.families, cfg.settings, (slots as any[]).map(x => ({ weekday: x.weekday, familyId: x.familyId ?? null, step: x.step ?? null, how: x.how ?? 'hand', assignees: x.assignees ?? [], hours: x.hours })))

  // Each line's Work tab section, and the day's crew per section (the Who row; else everyone on its lines).
  const famOf = new Map(cfg.families.map(f => [f.id, f]))
  const sectionOfCell = (c: any): SectionKey | null => {
    const fid = (prods as any[]).find(p => p.ourSku === c.ourSku)?.familyId
    return sectionOf(c.step, fid ? famOf.get(String(fid))?.filling ?? 'hand' : 'hand')
  }
  const crewOf = new Map<string, string[]>((crewRows as any[]).map(r => [r.sectionKey, r.assignees ?? []]))
  // Work tab order; dispatch (no section) last.
  const secIdx = (x: SectionKey | null) => (x ? SECTION_KEYS.indexOf(x) : SECTION_KEYS.length)
  const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x))

  const byPerson = new Map<string, DayTask[]>()
  const ordered = [...cells].map(c => ({ c, section: sectionOfCell(c) }))
    .sort((a, b) => secIdx(a.section) - secIdx(b.section) || STEPS.indexOf(a.c.step) - STEPS.indexOf(b.c.step)
      || String(label.get(a.c.ourSku) ?? a.c.ourSku).localeCompare(String(label.get(b.c.ourSku) ?? b.c.ourSku)))
  for (const { c, section } of ordered) for (const u of c.assignees as string[]) {
    if (onlyUid && u !== onlyUid) continue
    const list = byPerson.get(u) ?? []
    // A split line: their own share, and nobody "with" them (each has their own count).
    const mine = (c.shares ?? []).find((x: any) => x.person === u)
    const people = c.assignees as string[]
    // Hand work by a crew: an even share, any odd pack to the first name. A machine's crew shares one count.
    const hand = section !== 'ffs' && section !== 'small'
    const share = !mine && hand && people.length > 1
      ? Math.floor((c.plannedUnits ?? 0) / people.length) + (people[0] === u ? (c.plannedUnits ?? 0) % people.length : 0) : null
    // "with" only where the line's people differ from the section's crew shown above it.
    const crew = section ? crewOf.get(section) : undefined
    list.push({ ourSku: c.ourSku, displayName: label.get(c.ourSku) ?? c.ourSku, step: c.step, date: c.date, plannedUnits: mine ? mine.plannedUnits ?? 0 : c.plannedUnits ?? 0, doneUnits: mine ? mine.doneUnits ?? null : c.doneUnits ?? null,
      hours: Math.round((hrs.cells.get(hoursKey(c))?.byPerson.get(u) ?? 0) * 10) / 10, with: mine || (crew && sameSet(crew, people)) ? [] : people.filter(x => x !== u).map(nm),
      section, share })
    byPerson.set(u, list)
  }
  // The crew of each section a person is on: the Who row when it has them, else everyone on that section's lines.
  const crewsFor = (u: string, list: DayTask[]) => [...new Set(list.map(t => t.section).filter((x): x is SectionKey => !!x))].map(section => {
    const set = crewOf.get(section)
    const people = set?.includes(u) ? set : [...new Set(cells.filter(c => sectionOfCell(c) === section && (c.assignees as string[]).includes(u)).flatMap(c => c.assignees as string[]))]
    return { section, people: people.map(nm) }
  })
  const otherOf = new Map<string, DayOtherTask[]>()
  for (const t of tasks) for (const u of t.assignees as string[]) {
    if (onlyUid && u !== onlyUid) continue
    const list = otherOf.get(u) ?? []
    list.push({ id: String(t._id), kind: t.kind, task: t.task, units: t.units ?? null, doneUnits: t.doneUnits ?? null, hours: t.hours ?? 0, neededBy: t.neededBy ?? null, done: !!t.done, with: (t.assignees as string[]).filter(x => x !== u).map(nm) })
    otherOf.set(u, list)
  }
  const ids = onlyUid ? [onlyUid] : [...new Set([...roster.map(p => p.userId), ...byPerson.keys(), ...otherOf.keys()])]
  const people = ids.map(id => ({ userId: id, name: nm(id), guest: isGuest(id), tasks: byPerson.get(id) ?? [], other: otherOf.get(id) ?? [], crews: crewsFor(id, byPerson.get(id) ?? []) })).sort((a, b) => a.name.localeCompare(b.name))
  return { date, people }
}
