import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import { enrolledWorkers, employedOn } from './attendanceCalendar'
import PlannerFamily from '../models/PlannerFamily'
import PlanCrew from '../models/PlanCrew'
import { sectionOf } from './plannerCrews'
import { isStep, isDateKey, isGuest, normalizeGuest, stepOn, type Step } from './plannerMath'
import { plannerToday } from './plannerBoard'

// Every write to the plan — a single cell from the editor, or a paste / bulk assign / clear / copy last week
// — is a list of PARTIAL patches applied here, so the allowlist and the checks exist once. A field a
// patch leaves out keeps its stored value; that is how "paste counts only" keeps people, and how
// "clear" (planned 0, nobody) leaves an entered actual in place.

export const MAX_UNITS = 1_000_000
export const MAX_BATCH = 500

export interface Share { person: string; plannedUnits: number; doneUnits: number | null }
export interface CellPatch {
  ourSku: string; step: Step; date: string
  plannedUnits?: number; doneUnits?: number | null; assignees?: string[]; addAssignees?: boolean
  auto?: boolean   // planned by the app, not a person (prep before a new dispatch): the tile shows the system icon
  person?: string           // with a done-only patch on a split line: that person's count
  shares?: Share[]          // the whole split (cell editor): each person's target and count
  share?: { person: string; plannedUnits: number }   // one person's own target (+ Add, paste): splits a one-person line
}
export type PatchError = 'unknown_product' | 'step_off' | 'done_in_future' | 'unknown_assignee' | 'duplicate_cell' | 'split_cell'

// A line split by person: its total, count and people follow from the shares. A share with no target and no count goes.
export interface CellState { plannedUnits: number; doneUnits: number | null; assignees: string[]; shares: Share[] }
const fromShares = (all: Share[]): CellState => {
  const shares = all.filter(s => s.plannedUnits > 0 || s.doneUnits != null)
  if (shares.length <= 1) return { plannedUnits: shares[0]?.plannedUnits ?? 0, doneUnits: shares[0]?.doneUnits ?? null, assignees: shares.map(s => s.person), shares: [] }
  return { plannedUnits: shares.reduce((a, s) => a + s.plannedUnits, 0), doneUnits: shares.some(s => s.doneUnits != null) ? shares.reduce((a, s) => a + (s.doneUnits ?? 0), 0) : null, assignees: shares.map(s => s.person), shares }
}
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x))

/** What a patch makes of a cell (pure). 'split_cell' = a whole-line change a split line cannot take (change it per person). */
export function nextCell(c: CellState | null, p: CellPatch): CellState | 'split_cell' {
  const cur: CellState = c ? { ...c, shares: (c.shares ?? []).map(s => ({ ...s })) } : { plannedUnits: 0, doneUnits: null, assignees: [], shares: [] }
  if (p.shares) return fromShares(p.shares.map(s => ({ ...s })))
  if (p.share) {
    const { person, plannedUnits } = p.share
    if (cur.shares.length) {
      const s = cur.shares.find(x => x.person === person)
      return fromShares(s ? cur.shares.map(x => (x === s ? { ...x, plannedUnits } : x)) : [...cur.shares, { person, plannedUnits, doneUnits: null }])
    }
    if (!cur.assignees.length || (cur.assignees.length === 1 && cur.assignees[0] === person)) return { ...cur, plannedUnits, assignees: [person] }
    // One other person on it: it splits — theirs stays as it was, this person gets their own.
    if (cur.assignees.length === 1) return fromShares([{ person: cur.assignees[0], plannedUnits: cur.plannedUnits, doneUnits: cur.doneUnits }, { person, plannedUnits, doneUnits: null }])
    return { ...cur, assignees: [...cur.assignees, person] }   // a crew line (one shared count): they join the crew
  }
  if (cur.shares.length) {
    const doneOnly = p.plannedUnits === undefined && p.assignees === undefined
    if (doneOnly && p.doneUnits !== undefined) {
      if (p.person) {
        const s = cur.shares.find(x => x.person === p.person)
        return s ? fromShares(cur.shares.map(x => (x === s ? { ...x, doneUnits: p.doneUnits! } : x))) : 'split_cell'
      }
      // The whole line at once: not entered, done as planned, or none done — anything else is per person.
      if (p.doneUnits === null) return fromShares(cur.shares.map(x => ({ ...x, doneUnits: null })))
      if (p.doneUnits === cur.plannedUnits) return fromShares(cur.shares.map(x => ({ ...x, doneUnits: x.plannedUnits })))
      if (p.doneUnits === 0) return fromShares(cur.shares.map(x => ({ ...x, doneUnits: 0 })))
      return 'split_cell'
    }
    // Clear (no plan, nobody): the split goes; an entered count stays, as on any line.
    if (p.plannedUnits === 0 && p.assignees?.length === 0 && !p.addAssignees) return { plannedUnits: 0, doneUnits: p.doneUnits !== undefined ? p.doneUnits : cur.doneUnits, assignees: [], shares: [] }
    // Saved as it was (an editor opened and closed): kept. Any other whole-line change goes through the shares.
    const sameP = (p.plannedUnits ?? cur.plannedUnits) === cur.plannedUnits
    const sameA = p.assignees === undefined || (p.addAssignees ? p.assignees.every(a => cur.assignees.includes(a)) : sameSet(p.assignees, cur.assignees))
    const sameD = p.doneUnits === undefined || p.doneUnits === cur.doneUnits
    return sameP && sameA && sameD ? cur : 'split_cell'
  }
  const assignees = p.assignees === undefined ? cur.assignees : p.addAssignees ? [...new Set([...cur.assignees, ...p.assignees])] : p.assignees
  return { plannedUnits: p.plannedUnits ?? cur.plannedUnits, doneUnits: p.doneUnits !== undefined ? p.doneUnits : cur.doneUnits, assignees, shares: [] }
}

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
  const who = (x: unknown): string | null => (typeof x !== 'string' || !x ? null : isGuest(x) ? normalizeGuest(x) : x)
  if (b.person !== undefined) { const w = who(b.person); if (!w) return null; p.person = w }
  if (b.shares !== undefined) {
    if (!allowDone || !Array.isArray(b.shares) || b.shares.length > 20) return null
    const shares: Share[] = []
    for (const r of b.shares as any[]) {
      const w = who(r?.person)
      if (!w || !isCount(r.plannedUnits) || (r.doneUnits !== null && r.doneUnits !== undefined && !isCount(r.doneUnits)) || shares.some(s => s.person === w)) return null
      shares.push({ person: w, plannedUnits: r.plannedUnits, doneUnits: r.doneUnits ?? null })
    }
    p.shares = shares
  }
  if (b.share !== undefined) {
    const r = b.share as any, w = who(r?.person)
    if (!w || !isCount(r.plannedUnits)) return null
    p.share = { person: w, plannedUnits: r.plannedUnits }
  }
  return p
}

export async function applyPatches(orgId: string, uid: string, patches: CellPatch[], now: Date = new Date()) {
  const skipped: { index: number; error: PatchError }[] = []
  if (!patches.length) return { applied: 0, skipped }
  const [{ today }, products, workers, existing, crews] = await Promise.all([
    plannerToday(orgId, now),
    PlannerProduct.find({ orgId, ourSku: { $in: [...new Set(patches.map(p => p.ourSku))] } }).select('ourSku optionalSteps familyId onRolls').lean(),
    patches.some(p => [...(p.assignees ?? []), ...(p.shares ?? []).map(x => x.person), ...(p.share ? [p.share.person] : [])].some(u => !isGuest(u))) ? enrolledWorkers(orgId) : Promise.resolve([]),
    PlanCell.find({ orgId, $or: patches.map(p => ({ ourSku: p.ourSku, step: p.step, date: p.date })) }).lean(),
    PlanCrew.find({ orgId, date: { $in: [...new Set(patches.map(p => p.date))] } }).select('sectionKey date assignees').lean(),
  ])
  const crewOf = new Map((crews as any[]).map(c => [`${c.sectionKey}|${c.date}`, c.assignees as string[]]))
  const prod = new Map((products as any[]).map(p => [p.ourSku as string, p]))
  const famIds = [...new Set((products as any[]).map(p => p.familyId).filter(Boolean))]
  const fams = new Map((famIds.length ? await PlannerFamily.find({ orgId, _id: { $in: famIds } }).select('steps filling').lean() : []).map((f: any) => [String(f._id), f]))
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
      : p.shares?.some(s => s.doneUnits != null) && p.date > today ? 'done_in_future'
      : [...(p.assignees ?? []), ...(p.shares ?? []).map(s => s.person), ...(p.share ? [p.share.person] : [])].some(u => { if (isGuest(u)) return false; const w = worker.get(u); return !w || !employedOn(w, p.date) }) ? 'unknown_assignee'
      : touched.has(k) ? 'duplicate_cell'
      : null
    if (error) { skipped.push({ index, error }); return }
    touched.add(k)
    const c = cur.get(k)
    const next = nextCell(c ? { plannedUnits: c.plannedUnits ?? 0, doneUnits: c.doneUnits ?? null, assignees: c.assignees ?? [], shares: c.shares ?? [] } : null, p)
    if (next === 'split_cell') { skipped.push({ index, error: 'split_cell' }); touched.delete(k); return }
    const { plannedUnits, doneUnits, shares } = next
    let { assignees } = next
    // A new cell with nobody on it takes the Work tab's crew for its section and day (Who row, stage 3).
    if (!c && !assignees.length && !shares.length && plannedUnits > 0) {
      const fam = product.familyId ? fams.get(String(product.familyId)) : null
      const section = sectionOf(p.step, fam?.filling ?? null)
      const crew = section ? crewOf.get(`${section}|${p.date}`) : undefined
      if (crew?.length) assignees = crew
    }
    const filter = { orgId, ourSku: p.ourSku, step: p.step, date: p.date }
    const countOnly = p.plannedUnits === undefined && p.assignees === undefined && !p.shares && !p.share
    if (!plannedUnits && !assignees.length && doneUnits == null) ops.push({ deleteOne: { filter } })
    // A hand edit takes the cell over from the rhythm: a later refill leaves it alone (rhythm plan, decision 6).
    // 'auto' (planned by the app) is also kept by a refill, but shows the system icon until someone edits it.
    // Entering only a done count records output; it does not change the plan, so the cell keeps who made it.
    else ops.push({ updateOne: { filter, update: p.auto
      ? { $set: { plannedUnits, doneUnits, assignees, shares, updatedBy: uid, source: 'auto' } }
      : countOnly ? { $set: { doneUnits, shares, updatedBy: uid } }
      : { $set: { plannedUnits, doneUnits, assignees, shares, updatedBy: uid }, $unset: { source: 1 } }, upsert: true } })
  })
  if (ops.length) await PlanCell.bulkWrite(ops, { ordered: false })
  return { applied: ops.length, skipped }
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
  // A split line (or onto one): each person's leftover moves as their own share and adds to theirs that day.
  const asShares = (c: any): Share[] | null => c?.shares?.length ? c.shares.map((x: any) => ({ person: x.person, plannedUnits: x.plannedUnits ?? 0, doneUnits: x.doneUnits ?? null }))
    : !c ? [] : (c.assignees ?? []).length === 1 ? [{ person: c.assignees[0], plannedUnits: c.plannedUnits ?? 0, doneUnits: c.doneUnits ?? null }]
    : !(c.assignees ?? []).length && !(c.plannedUnits ?? 0) ? [] : null
  if (src.shares?.length || dst?.shares?.length) {
    const from = asShares(src), into = asShares(dst)
    if (!from || !into) return { error: 'split_cell' }
    const leftOf = (x: Share) => (x.doneUnits != null ? Math.max(0, x.plannedUnits - x.doneUnits) : x.plannedUnits)
    const moved = from.reduce((a, x) => a + leftOf(x), 0)
    if (!moved) return { error: 'nothing_to_move' }
    const target = into.map(x => ({ ...x }))
    for (const x of from) {
      if (!leftOf(x)) continue
      const t = target.find(y => y.person === x.person)
      if (t) t.plannedUnits += leftOf(x); else target.push({ person: x.person, plannedUnits: leftOf(x), doneUnits: null })
    }
    const intoR = await applyPatches(orgId, uid, [{ ourSku: m.ourSku, step: m.step, date: m.to, shares: target }], now)
    if (intoR.skipped.length) return { error: intoR.skipped[0].error }
    await applyPatches(orgId, uid, [{ ourSku: m.ourSku, step: m.step, date: m.from, shares: from.map(x => ({ ...x, plannedUnits: x.doneUnits ?? 0 })) }], now)
    return { moved, to: m.to, before: [
      { date: m.from, plannedUnits: src.plannedUnits ?? 0, assignees: src.assignees ?? [] },
      { date: m.to, plannedUnits: dst?.plannedUnits ?? 0, assignees: dst?.assignees ?? [] },
    ] }
  }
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
