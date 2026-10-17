import type { PlannerRow, Step } from './types'
import { cellKey, cellOf, hasWork, parseCellKey } from './view'
import { addDays } from './dates'

// Spreadsheet-style bulk entry, as pure functions over (visible sub-task row × visible day). Every
// result is a list of PARTIAL patches for POST /planner/cells/batch — a field left out keeps its value
// on the server, and actuals (doneUnits) are never written from here.
export type GridPos = { ourSku: string; step: Step }
export type ClipCell = { plannedUnits: number; assignees: string[] }
export type Block = (ClipCell | null)[][]
export interface BatchPatch { ourSku: string; step: Step; date: string; plannedUnits?: number; assignees?: string[]; addAssignees?: boolean; auto?: boolean }

const rowIndex = (rows: GridPos[], key: string) => { const p = parseCellKey(key); return rows.findIndex(r => r.ourSku === p.ourSku && r.step === p.step) }

export function rectKeys(rows: GridPos[], days: string[], a: string, b: string): Set<string> {
  const r1 = rowIndex(rows, a), r2 = rowIndex(rows, b)
  const c1 = days.indexOf(parseCellKey(a).date), c2 = days.indexOf(parseCellKey(b).date)
  const out = new Set<string>()
  if ([r1, r2, c1, c2].some(x => x < 0)) return out
  for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++)
    for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) out.add(cellKey(rows[r].ourSku, rows[r].step, days[c]))
  return out
}

/** Arrow keys: the cell one step from `from` in (visible row × visible day) space, clamped at the edges.
 *  The first visible cell when nothing is selected, or the selection is no longer visible. */
export function stepKey(rows: GridPos[], days: string[], from: string | null, dRow: number, dCol: number): string | null {
  if (!rows.length || !days.length) return null
  const r = from ? rowIndex(rows, from) : -1, c = from ? days.indexOf(parseCellKey(from).date) : -1
  if (r < 0 || c < 0) return cellKey(rows[0].ourSku, rows[0].step, days[0])
  const nr = Math.min(rows.length - 1, Math.max(0, r + dRow)), nc = Math.min(days.length - 1, Math.max(0, c + dCol))
  return cellKey(rows[nr].ourSku, rows[nr].step, days[nc])
}

function box(rows: GridPos[], days: string[], sel: Set<string>) {
  const pts = [...sel].map(k => ({ k, r: rowIndex(rows, k), c: days.indexOf(parseCellKey(k).date) })).filter(p => p.r >= 0 && p.c >= 0)
  if (!pts.length) return null
  return { pts, r0: Math.min(...pts.map(p => p.r)), c0: Math.min(...pts.map(p => p.c)), r1: Math.max(...pts.map(p => p.r)), c1: Math.max(...pts.map(p => p.c)) }
}

export function copyBlock(products: PlannerRow[], rows: GridPos[], days: string[], sel: Set<string>) {
  const b = box(rows, days, sel)
  if (!b) return null
  const byKey = new Map(products.map(p => [p.ourSku, p]))
  const block: Block = [], lines: string[] = []
  for (let r = b.r0; r <= b.r1; r++) {
    const out: (ClipCell | null)[] = [], line: string[] = []
    for (let c = b.c0; c <= b.c1; c++) {
      const { ourSku, step } = rows[r]
      const cell = sel.has(cellKey(ourSku, step, days[c])) ? cellOf(byKey.get(ourSku)!, step, days[c]) : undefined
      out.push(hasWork(cell) ? { plannedUnits: cell!.plannedUnits, assignees: [...cell!.assignees] } : null)
      line.push(hasWork(cell) ? String(cell!.plannedUnits || '') : '')
    }
    block.push(out); lines.push(line.join('\t'))
  }
  return { block, tsv: lines.join('\n'), count: b.pts.length }
}

/** A block from Excel / Google Sheets: counts only. Non-numbers and blanks are holes, not zeros. */
export const parseTsv = (text: string): Block =>
  text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map(line => line.split('\t').map(x => {
    const n = parseInt(x.replace(/[^\d]/g, ''), 10)
    return Number.isFinite(n) ? { plannedUnits: n, assignees: [] } : null
  }))

export function pastePatches(rows: GridPos[], days: string[], sel: Set<string>, block: Block, withPeople: boolean) {
  const b = box(rows, days, sel)
  const patches: BatchPatch[] = []
  let skipped = 0
  if (!b) return { patches, skipped }
  const put = (key: string, v: ClipCell) => {
    const p = parseCellKey(key)
    patches.push(withPeople ? { ...p, plannedUnits: v.plannedUnits, assignees: [...v.assignees] } : { ...p, plannedUnits: v.plannedUnits })
  }
  if (block.length === 1 && block[0].length === 1 && b.pts.length > 1) {
    if (block[0][0]) for (const p of [...b.pts].sort((x, y) => x.r - y.r || x.c - y.c)) put(p.k, block[0][0])   // one value fills every selected cell
    return { patches, skipped }
  }
  block.forEach((line, i) => line.forEach((v, j) => {
    if (!v) return
    const row = rows[b.r0 + i], day = days[b.c0 + j]
    if (!row || !day) { skipped++; return }   // ran off the visible grid
    put(cellKey(row.ourSku, row.step, day), v)
  }))
  return { patches, skipped }
}

export function clearPatches(products: PlannerRow[], sel: Set<string>) {
  const byKey = new Map(products.map(p => [p.ourSku, p]))
  const patches: BatchPatch[] = []
  let kept = 0
  for (const key of sel) {
    const p = parseCellKey(key)
    const row = byKey.get(p.ourSku)
    const c = row && cellOf(row, p.step, p.date)
    if (!hasWork(c)) continue
    if (c!.doneUnits != null) kept++                  // plan + people go; the server keeps the actual
    patches.push({ ...p, plannedUnits: 0, assignees: [] })
  }
  return { patches, kept }
}

export const assignPatches = (sel: Set<string>, people: string[], replace: boolean): BatchPatch[] =>
  [...sel].map(k => (replace ? { ...parseCellKey(k), assignees: people } : { ...parseCellKey(k), assignees: people, addAssignees: true }))

/** Undo (Decision 9): diff two loads of the same window. Each cell whose plan or people changed goes
 *  back to its earlier plan + people (a cell that did not exist → 0 and nobody, which the server deletes
 *  unless it carries an actual). Actuals are not compared: bulk changes never write them. */
export function undoPatches(before: PlannerRow[], after: PlannerRow[]): BatchPatch[] {
  const index = (rows: PlannerRow[]) => {
    const m = new Map<string, { plannedUnits: number; assignees: string[] }>()
    for (const r of rows) for (const s of r.steps) for (const c of s.cells) m.set(cellKey(r.ourSku, s.step, c.date), c)
    return m
  }
  const was = index(before), now = index(after)
  const out: BatchPatch[] = []
  for (const key of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const b = was.get(key), a = now.get(key)
    if ((b?.plannedUnits ?? 0) === (a?.plannedUnits ?? 0) && (b?.assignees ?? []).join('\n') === (a?.assignees ?? []).join('\n')) continue
    out.push({ ...parseCellKey(key), plannedUnits: b?.plannedUnits ?? 0, assignees: [...(b?.assignees ?? [])] })
  }
  return out
}

/** A new dispatch brings its prep with it: every other step ticked for the product (stickering, batch-coding,
 *  filling…) is planned for the same units the day before — today at the earliest, since a past day would only
 *  raise "actual not entered". Nobody is assigned, and a step already planned that day is left alone; the
 *  cells are ordinary ones, so they move with cut / paste like any other. */
export function prepForDispatch(row: PlannerRow, date: string, units: number, today: string): BatchPatch[] {
  if (units <= 0) return []
  const day = [addDays(date, -1), today].sort()[1]
  return row.steps
    .filter(s => s.on && s.step !== 'dispatch' && !hasWork(cellOf(row, s.step, day)))
    .map(s => ({ ourSku: row.ourSku, step: s.step, date: day, plannedUnits: units, assignees: [], auto: true }))
}

/** What is filled goes out the same day: a new filling brings a Dispatch cell for the same units on that day,
 *  unless that day's dispatch is already planned. Planned by the app (system icon), nobody assigned. */
export function dispatchForFill(row: PlannerRow, date: string, units: number): BatchPatch[] {
  if (units <= 0 || hasWork(cellOf(row, 'dispatch', date))) return []
  return [{ ourSku: row.ourSku, step: 'dispatch', date, plannedUnits: units, assignees: [], auto: true }]
}

export interface OffRhythm { step: Step; date: string; runsOn: number[] }   // runsOn: weekdays the rhythm does run it
/** Prep placed on a weekday the rhythm does not run that step for the product's family. Only for a product in a
 *  family (the rhythm is by family) and once a rhythm exists; an 'all' slot counts for stickering / batch-coding. */
export function offRhythm(row: PlannerRow, prep: BatchPatch[], work: { weekday: number; familyId: string; step: Step; packSizes?: number[] }[]): OffRhythm[] {
  if (!row.familyId || !work.length) return []
  return prep.flatMap(p => {
    // A filling slot limited to pack sizes only runs this product if its size is one of them.
    const sizeOk = (w: { packSizes?: number[] }) => !w.packSizes?.length || (row.packSizeGrams != null && w.packSizes.includes(row.packSizeGrams))
    const runsOn = [...new Set(work.filter(w => w.step === p.step && sizeOk(w) && (w.familyId === row.familyId || (w.familyId === 'all' && (p.step === 'stickering' || p.step === 'batch_coding')))).map(w => w.weekday))].sort()
    return runsOn.includes(new Date(`${p.date}T00:00:00Z`).getUTCDay()) ? [] : [{ step: p.step, date: p.date, runsOn }]
  })
}
