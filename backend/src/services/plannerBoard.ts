import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import User from '../models/User'
import { attendanceSettings, localDateKey } from './attendance'
import { enrolledWorkers, employedOn, shiftDate } from './attendanceCalendar'
import { STEPS, ALWAYS_STEPS, stepCoverage, behindUnits, missingActuals, windowDates, isGuest, guestName, type Step } from './plannerMath'
import { openDemand, ensurePlannerProducts, mostCommon, type ProductDemand } from './plannerDemand'

export interface Person { userId: string; name: string }
export interface CellDto { date: string; plannedUnits: number; doneUnits: number | null; assignees: string[] }
export interface StepDto { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: CellDto[] }
export interface SoChipDto { key: string; brand: string; soCode: string; units: number; target: string | null; missed: boolean }
export interface PlannerRowDto {
  ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null
  requiredUnits: number; requiredKg: number | null; sos: SoChipDto[]; steps: StepDto[]
  shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean
}
// guests = 'name:<Name>' assignees (people not in MFlow) used in the last 60 days, so the picker offers them again.
export interface PlannerResponse { today: string; start: string; dates: string[]; people: Person[]; guests: string[]; products: PlannerRowDto[]; lastWeekHasPlan: boolean }
export interface DayTask { ourSku: string; displayName: string; step: Step; plannedUnits: number; with: string[] }
export interface DaySheetPerson { userId: string; name: string; guest: boolean; tasks: DayTask[] }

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

export async function buildPlanner(orgId: string, start?: string, now: Date = new Date()): Promise<PlannerResponse> {
  const { tz, today } = await plannerToday(orgId, now)
  const from = start ?? today
  const dates = windowDates(from)
  const demand = await openDemand(orgId, tz, now)
  const products = new Map((await ensurePlannerProducts(orgId, demand)).map((p: any) => [p.ourSku as string, p]))
  const skus = [...products.keys()]
  // Coverage credits past work back to the earliest open SO's arrival, so load from there (or the window start).
  const lowerBound = [from, today, ...demand.flatMap(r => r.sos.map(s => s.receivedOn))].sort()[0]
  const [cells, people, lastWeek, recent] = await Promise.all([
    skus.length ? PlanCell.find({ orgId, ourSku: { $in: skus }, date: { $gte: lowerBound } }).lean() : Promise.resolve([] as any[]),
    plannerRoster(orgId, dates),
    PlanCell.exists({ orgId, date: { $gte: shiftDate(from, -7), $lt: from } }),
    PlanCell.distinct('assignees', { orgId, date: { $gte: shiftDate(today, -60) }, assignees: { $regex: '^name:' } }),
  ])
  const guests = (recent as string[]).filter(isGuest).sort((a, b) => guestName(a).localeCompare(guestName(b)))

  const cellsOf = new Map<string, CellDto[]>()
  for (const c of cells as any[]) {
    const k = `${c.ourSku}|${c.step}`
    const list = cellsOf.get(k) ?? []
    list.push({ date: c.date, plannedUnits: c.plannedUnits ?? 0, doneUnits: c.doneUnits ?? null, assignees: c.assignees ?? [] })
    cellsOf.set(k, list)
  }
  for (const list of cellsOf.values()) list.sort((a, b) => a.date.localeCompare(b.date))
  const inWindow = (c: CellDto) => c.date >= dates[0] && c.date <= dates[dates.length - 1]

  const rows: PlannerRowDto[] = demand.map(r => {
    const p = products.get(r.ourSku)
    const packSizeGrams: number | null = p?.packSizeGrams ?? r.packSizeGrams
    const requiredUnits = r.sos.reduce((a, s) => a + s.remainingUnits, 0)
    const targets = r.sos.map(s => ({ key: s.key, date: s.target, units: s.remainingUnits }))
    const credit = { from: r.sos.map(s => s.receivedOn).sort()[0] ?? null, alreadyDispatched: r.sos.reduce((a, s) => a + s.dispatchedUnits, 0) }
    const steps = STEPS.map(step => {
      const on = r.inCatalog && (ALWAYS_STEPS.includes(step) || ((p?.optionalSteps as string[]) ?? []).includes(step))
      const all = cellsOf.get(`${r.ourSku}|${step}`) ?? []
      return {
        step, on, all,
        short: on && stepCoverage(step, targets, all, today, credit).some(c => c.short > 0),
        behindUnits: on ? behindUnits(all, today) : 0,
        missingActuals: on ? missingActuals(all, today).length : 0,
      }
    })
    const dated = r.sos.map(s => s.target).filter((t): t is string => !!t).sort()
    return {
      ourSku: r.ourSku, displayName: nameFor(r, p), inCatalog: r.inCatalog, packSizeGrams, requiredUnits,
      requiredKg: packSizeGrams ? Math.round(requiredUnits * packSizeGrams / 100) / 10 : null,
      sos: r.sos.map(s => ({ key: s.key, brand: s.brand, soCode: s.soCode, units: s.remainingUnits, target: s.target, missed: !!s.target && s.target < today })),
      steps: steps.map(({ all, ...s }) => ({ ...s, cells: all.filter(inWindow) })),
      shortSteps: steps.filter(s => s.short).map(s => s.step),
      firstTarget: dated[0] ?? null, lastTarget: dated[dated.length - 1] ?? null,
      behind: steps.some(s => s.on && (s.behindUnits > 0 || s.missingActuals > 0)),
    }
  })
  rows.sort((a, b) => b.requiredUnits - a.requiredUnits || a.displayName.localeCompare(b.displayName))

  return { today, start: from, dates, people, guests, products: rows, lastWeekHasPlan: !!lastWeek }
}

// One card per person for a date. Everyone on the roster appears (on screen); onlyUid = a worker's own sheet.
export async function buildDaySheet(orgId: string, date: string, onlyUid?: string): Promise<{ date: string; people: DaySheetPerson[] }> {
  const [cells, roster] = await Promise.all([
    PlanCell.find({ orgId, date, ...(onlyUid ? { assignees: onlyUid } : { 'assignees.0': { $exists: true } }) }).lean() as Promise<any[]>,
    plannerRoster(orgId, [date]),
  ])
  const names = new Map(roster.map(p => [p.userId, p.name]))
  const unknown = [...new Set(cells.flatMap(c => c.assignees as string[]))].filter(u => !names.has(u) && !isGuest(u))
  const [extra, prods] = await Promise.all([
    unknown.length ? User.find({ orgId, firebaseUid: { $in: unknown } }).select('firebaseUid displayName').lean() : Promise.resolve([] as any[]),
    PlannerProduct.find({ orgId, ourSku: { $in: [...new Set(cells.map(c => c.ourSku))] } }).select('ourSku displayName').lean(),
  ])
  for (const u of extra as any[]) names.set(u.firebaseUid, u.displayName)
  const label = new Map((prods as any[]).map(p => [p.ourSku, p.displayName]))
  const nm = (u: string) => (isGuest(u) ? guestName(u) : names.get(u) ?? 'Former employee')

  const byPerson = new Map<string, DayTask[]>()
  const ordered = [...cells].sort((a, b) => STEPS.indexOf(a.step) - STEPS.indexOf(b.step) || String(label.get(a.ourSku) ?? a.ourSku).localeCompare(String(label.get(b.ourSku) ?? b.ourSku)))
  for (const c of ordered) for (const u of c.assignees as string[]) {
    if (onlyUid && u !== onlyUid) continue
    const list = byPerson.get(u) ?? []
    list.push({ ourSku: c.ourSku, displayName: label.get(c.ourSku) ?? c.ourSku, step: c.step, plannedUnits: c.plannedUnits ?? 0, with: (c.assignees as string[]).filter(x => x !== u).map(nm) })
    byPerson.set(u, list)
  }
  const ids = onlyUid ? [onlyUid] : [...new Set([...roster.map(p => p.userId), ...byPerson.keys()])]
  const people = ids.map(id => ({ userId: id, name: nm(id), guest: isGuest(id), tasks: byPerson.get(id) ?? [] })).sort((a, b) => a.name.localeCompare(b.name))
  return { date, people }
}
