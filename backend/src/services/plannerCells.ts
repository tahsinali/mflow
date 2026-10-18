import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import { enrolledWorkers, employedOn, shiftDate } from './attendanceCalendar'
import PlannerFamily from '../models/PlannerFamily'
import { isStep, isDateKey, windowDates, daysBetween, isGuest, normalizeGuest, stepOn, type Step } from './plannerMath'
import { openDemand } from './plannerDemand'
import { plannerToday } from './plannerBoard'

// Every write to the plan — a single cell from the editor, or a paste / bulk assign / clear / copy last week
// — is a list of PARTIAL patches applied here, so the allowlist and the checks exist once. A field a
// patch leaves out keeps its stored value; that is how "paste counts only" keeps people, and how
// "clear" (planned 0, nobody) leaves an entered actual in place.

export const MAX_UNITS = 1_000_000
export const MAX_BATCH = 500

export interface CellPatch {
  ourSku: string; step: Step; date: string
  plannedUnits?: number; doneUnits?: number | null; assignees?: string[]; addAssignees?: boolean
  auto?: boolean   // planned by the app, not a person (prep before a new dispatch): the tile shows the system icon
}
export type PatchError = 'unknown_product' | 'step_off' | 'done_in_future' | 'unknown_assignee' | 'duplicate_cell'

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_UNITS

/** Field allowlist. Anything not named here (orgId, updatedBy, …) is ignored. null = malformed. */
export function parsePatch(raw: unknown, allowDone: boolean): CellPatch | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  if (typeof b.ourSku !== 'string' || !b.ourSku || !isStep(b.step) || !isDateKey(b.date)) return null
  const p: CellPatch = { ourSku: b.ourSku, step: b.step, date: b.date }
  if (b.plannedUnits !== undefined) { if (!isCount(b.plannedUnits)) return null; p.plannedUnits = b.plannedUnits }
  if (b.doneUnits !== undefined) {
    if (!allowDone || (b.doneUnits !== null && !isCount(b.doneUnits))) return null
    p.doneUnits = b.doneUnits as number | null
  }
  if (b.assignees !== undefined) {
    if (!Array.isArray(b.assignees) || !b.assignees.every(a => typeof a === 'string' && a.length > 0)) return null
    const list = (b.assignees as string[]).map(a => (isGuest(a) ? normalizeGuest(a) : a))
    if (list.some(a => a === null)) return null                 // a blank or over-long typed name
    p.assignees = [...new Set(list as string[])]
  }
  if (b.addAssignees !== undefined) { if (typeof b.addAssignees !== 'boolean') return null; p.addAssignees = b.addAssignees }
  if (b.auto !== undefined) { if (typeof b.auto !== 'boolean') return null; p.auto = b.auto }
  return p
}

export async function applyPatches(orgId: string, uid: string, patches: CellPatch[], now: Date = new Date()) {
  const skipped: { index: number; error: PatchError }[] = []
  if (!patches.length) return { applied: 0, skipped }
  const [{ today }, products, workers, existing] = await Promise.all([
    plannerToday(orgId, now),
    PlannerProduct.find({ orgId, ourSku: { $in: [...new Set(patches.map(p => p.ourSku))] } }).select('ourSku optionalSteps familyId onRolls').lean(),
    patches.some(p => p.assignees?.some(u => !isGuest(u))) ? enrolledWorkers(orgId) : Promise.resolve([]),
    PlanCell.find({ orgId, $or: patches.map(p => ({ ourSku: p.ourSku, step: p.step, date: p.date })) }).lean(),
  ])
  const prod = new Map((products as any[]).map(p => [p.ourSku as string, p]))
  const famIds = [...new Set((products as any[]).map(p => p.familyId).filter(Boolean))]
  const fams = new Map((famIds.length ? await PlannerFamily.find({ orgId, _id: { $in: famIds } }).select('steps').lean() : []).map((f: any) => [String(f._id), f]))
  const worker = new Map(workers.map(w => [w.userId, w]))
  const cur = new Map((existing as any[]).map(c => [`${c.ourSku}|${c.step}|${c.date}`, c]))
  const touched = new Set<string>()
  const ops: any[] = []

  patches.forEach((p, index) => {
    const k = `${p.ourSku}|${p.step}|${p.date}`
    const product = prod.get(p.ourSku)
    const error: PatchError | null =
      !product ? 'unknown_product'
      : !stepOn(p.step, product, product.familyId ? fams.get(String(product.familyId)) ?? null : null) ? 'step_off'
      : p.doneUnits != null && p.date > today ? 'done_in_future'
      : (p.assignees ?? []).some(u => { if (isGuest(u)) return false; const w = worker.get(u); return !w || !employedOn(w, p.date) }) ? 'unknown_assignee'
      : touched.has(k) ? 'duplicate_cell'
      : null
    if (error) { skipped.push({ index, error }); return }
    touched.add(k)
    const c = cur.get(k)
    const prev: string[] = c?.assignees ?? []
    const plannedUnits = p.plannedUnits ?? c?.plannedUnits ?? 0
    const doneUnits = p.doneUnits !== undefined ? p.doneUnits : (c?.doneUnits ?? null)
    const assignees = p.assignees === undefined ? prev : p.addAssignees ? [...new Set([...prev, ...p.assignees])] : p.assignees
    const filter = { orgId, ourSku: p.ourSku, step: p.step, date: p.date }
    if (!plannedUnits && !assignees.length && doneUnits == null) ops.push({ deleteOne: { filter } })
    // A hand edit takes the cell over from the rhythm: a later refill leaves it alone (rhythm plan, decision 6).
    // 'auto' (planned by the app) is also kept by a refill, but shows the system icon until someone edits it.
    // Entering only a done count records output; it does not change the plan, so the cell keeps who made it.
    else ops.push({ updateOne: { filter, update: p.auto
      ? { $set: { plannedUnits, doneUnits, assignees, updatedBy: uid, source: 'auto' } }
      : p.plannedUnits === undefined && p.assignees === undefined ? { $set: { doneUnits, updatedBy: uid } }
      : { $set: { plannedUnits, doneUnits, assignees, updatedBy: uid }, $unset: { source: 1 } }, upsert: true } })
  })
  if (ops.length) await PlanCell.bulkWrite(ops, { ordered: false })
  return { applied: ops.length, skipped }
}

export interface WeekCell { ourSku: string; step: Step; date: string; plannedUnits: number; assignees: string[] }
export interface CopyWeekOpts { from: string; to: string; withCounts: boolean; replace: boolean }

// "Copy last week": each busy cell of the source week → the same weekday in the target week.
// People always, counts optionally, actuals never. A target cell that already has a plan is kept
// unless `replace`, so running it twice is harmless. Days before today are skipped (they would only
// raise "actual not entered"), and so are products with no open orders now: they have no grid row,
// so a copied cell would be invisible yet still print on someone's day sheet.
export function weekCopyPatches(source: WeekCell[], target: WeekCell[], o: CopyWeekOpts & { today: string; inPlan: Set<string> }) {
  const shift = daysBetween(o.from, o.to)
  const busy = (c: WeekCell) => c.plannedUnits > 0 || c.assignees.length > 0
  const have = new Map(target.map(c => [`${c.ourSku}|${c.step}|${c.date}`, c]))
  const patches: CellPatch[] = []
  let kept = 0, past = 0, notInPlan = 0
  for (const c of source) {
    if (!busy(c) || (!o.withCounts && !c.assignees.length)) continue   // nothing to copy
    if (!o.inPlan.has(c.ourSku)) { notInPlan++; continue }
    const date = shiftDate(c.date, shift)
    if (date < o.today) { past++; continue }
    const t = have.get(`${c.ourSku}|${c.step}|${date}`)
    if (t && busy(t) && !o.replace) { kept++; continue }
    patches.push(o.withCounts
      ? { ourSku: c.ourSku, step: c.step, date, plannedUnits: c.plannedUnits, assignees: [...c.assignees] }
      : { ourSku: c.ourSku, step: c.step, date, assignees: [...c.assignees] })
  }
  patches.sort((a, b) => a.date.localeCompare(b.date) || a.ourSku.localeCompare(b.ourSku) || a.step.localeCompare(b.step))
  return { patches, kept, past, notInPlan }
}

export async function copyWeek(orgId: string, uid: string, o: CopyWeekOpts, now: Date = new Date()) {
  const { tz, today } = await plannerToday(orgId, now)
  const src = windowDates(o.from), dst = windowDates(o.to)
  const [demand, source, target] = await Promise.all([
    openDemand(orgId, tz, now),
    PlanCell.find({ orgId, date: { $gte: src[0], $lte: src[6] } }).select('ourSku step date plannedUnits assignees').lean(),
    PlanCell.find({ orgId, date: { $gte: dst[0], $lte: dst[6] } }).select('ourSku step date plannedUnits assignees').lean(),
  ])
  const inPlan = new Set(demand.filter(r => r.inCatalog).map(r => r.ourSku))
  const { patches, ...counts } = weekCopyPatches(source as any[], target as any[], { ...o, today, inPlan })
  // Same checks as every other write: a person who has left, or a step no longer ticked, is refused.
  return { ...(await applyPatches(orgId, uid, patches, now)), ...counts }
}

export type MoveError = PatchError | 'not_found' | 'nothing_to_move' | 'move_to_past' | 'same_day'
export interface MoveResult { moved: number; to: string; before: { plannedUnits: number; assignees: string[]; date: string }[] }

// Move a line to another day (Tahsin 2026-10-18): carry over what is left of an unfinished day, or pull work
// earlier when there are hands for it. What moves is what is LEFT — planned less done when a count is entered,
// else the whole plan; the from-day keeps what was done (and its people, as history), so its count still reads
// right. The to-day ADDS it to whatever it already holds (any day, not only the week on screen) and takes the
// people. The to-day is written first: a refused one (someone not employed that day) moves nothing.
// before: both cells as they were, for undo.
export async function moveCell(orgId: string, uid: string, m: { ourSku: string; step: Step; from: string; to: string }, now: Date = new Date()): Promise<MoveResult | { error: MoveError }> {
  if (m.from === m.to) return { error: 'same_day' }
  const { today } = await plannerToday(orgId, now)
  if (m.to < today) return { error: 'move_to_past' }
  const [src, dst] = await Promise.all([
    PlanCell.findOne({ orgId, ourSku: m.ourSku, step: m.step, date: m.from }).lean() as Promise<any>,
    PlanCell.findOne({ orgId, ourSku: m.ourSku, step: m.step, date: m.to }).lean() as Promise<any>,
  ])
  if (!src) return { error: 'not_found' }
  const done: number | null = src.doneUnits ?? null
  const left = done != null ? Math.max(0, (src.plannedUnits ?? 0) - done) : (src.plannedUnits ?? 0)
  if (!left) return { error: 'nothing_to_move' }
  const people: string[] = src.assignees ?? []
  const into = await applyPatches(orgId, uid, [{ ourSku: m.ourSku, step: m.step, date: m.to, plannedUnits: (dst?.plannedUnits ?? 0) + left, assignees: [...new Set([...(dst?.assignees ?? []), ...people])] }], now)
  if (into.skipped.length) return { error: into.skipped[0].error }
  await applyPatches(orgId, uid, [{ ourSku: m.ourSku, step: m.step, date: m.from, plannedUnits: done ?? 0, assignees: done != null ? people : [] }], now)
  return { moved: left, to: m.to, before: [
    { date: m.from, plannedUnits: src.plannedUnits ?? 0, assignees: people },
    { date: m.to, plannedUnits: dst?.plannedUnits ?? 0, assignees: dst?.assignees ?? [] },
  ] }
}
