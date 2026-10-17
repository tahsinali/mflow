import { describe, expect, test } from 'vitest'
import { assignPatches, clearPatches, dispatchForFill, offRhythm, prepForDispatch, copyBlock, parseTsv, pastePatches, rectKeys, stepKey, undoPatches } from './bulk'
import { cellKey } from './view'
import type { PlannerRow, Step } from './types'

const D = ['2026-10-15', '2026-10-16', '2026-10-17']
const rows = [{ ourSku: 'A', step: 'filling_casing' as Step }, { ourSku: 'A', step: 'dispatch' as Step }, { ourSku: 'B', step: 'dispatch' as Step }]
const k = (r: number, c: number) => cellKey(rows[r].ourSku, rows[r].step, D[c])
const product = (ourSku: string, cells: Partial<Record<Step, { date: string; plannedUnits: number; doneUnits?: number | null; assignees?: string[] }[]>>): PlannerRow => ({
  ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, sos: [], shortSteps: [],
  firstTarget: null, lastTarget: null, behind: false, familyId: null, onRolls: false,
  steps: (['grinding', 'mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'] as Step[]).map(step => ({
    step, on: step === 'filling_casing' || step === 'dispatch', short: false, behindUnits: 0, missingActuals: 0,
    cells: (cells[step] ?? []).map(c => ({ doneUnits: null, assignees: [], ...c })),
  })),
})

test('arrow keys: one step in visible space, clamped at the edges; first cell when nothing is selected', () => {
  expect(stepKey(rows, D, k(0, 0), 1, 0)).toBe(k(1, 0))
  expect(stepKey(rows, D, k(0, 0), 0, 1)).toBe(k(0, 1))
  expect(stepKey(rows, D, k(0, 0), -1, -1)).toBe(k(0, 0))
  expect(stepKey(rows, D, k(2, 2), 1, 1)).toBe(k(2, 2))
  expect(stepKey(rows, D, null, 1, 0)).toBe(k(0, 0))
  expect(stepKey(rows, D, cellKey('GONE', 'dispatch', D[0]), 1, 0)).toBe(k(0, 0))   // collapsed / filtered away
  expect(stepKey([], D, null, 1, 0)).toBeNull()
})

test('rectKeys spans visible rows × days between two corners, either direction', () => {
  expect([...rectKeys(rows, D, k(2, 2), k(1, 1))].sort()).toEqual([k(1, 1), k(1, 2), k(2, 1), k(2, 2)].sort())
  expect(rectKeys(rows, D, k(0, 0), cellKey('GONE', 'dispatch', D[0])).size).toBe(0)
})

describe('copy → paste', () => {
  const products = [product('A', { filling_casing: [{ date: D[0], plannedUnits: 100, assignees: ['u1'] }] }), product('B', {})]
  test('copy gives a rectangle and a TSV of counts', () => {
    const r = copyBlock(products, rows, D, new Set([k(0, 0), k(0, 1)]))!
    expect(r.block).toEqual([[{ plannedUnits: 100, assignees: ['u1'] }, null]])
    expect(r.tsv).toBe('100\t')
    expect(r.count).toBe(2)
  })
  test('MFlow paste brings people; Excel paste is counts only; overflow is counted', () => {
    const mflow = pastePatches(rows, D, new Set([k(1, 2)]), [[{ plannedUnits: 5, assignees: ['u1'] }, { plannedUnits: 6, assignees: [] }]], true)
    expect(mflow.patches).toEqual([{ ourSku: 'A', step: 'dispatch', date: D[2], plannedUnits: 5, assignees: ['u1'] }])
    expect(mflow.skipped).toBe(1)
    const excel = pastePatches(rows, D, new Set([k(0, 0)]), parseTsv('10\t20\r\n30\t\n'), false)
    expect(excel.patches).toEqual([
      { ourSku: 'A', step: 'filling_casing', date: D[0], plannedUnits: 10 },
      { ourSku: 'A', step: 'filling_casing', date: D[1], plannedUnits: 20 },
      { ourSku: 'A', step: 'dispatch', date: D[0], plannedUnits: 30 },
    ])
  })
  test('one value onto many selected cells fills them all', () => {
    const r = pastePatches(rows, D, new Set([k(0, 0), k(2, 2)]), parseTsv('7'), false)
    expect(r.patches.map(p => p.plannedUnits)).toEqual([7, 7])
  })
})

test('parseTsv: thousands separators, blanks and text', () => {
  expect(parseTsv('1,200\tabc\t\n3')).toEqual([[{ plannedUnits: 1200, assignees: [] }, null, null], [{ plannedUnits: 3, assignees: [] }]])
})

test('clear keeps cells with an actual and skips empty ones', () => {
  const products = [product('A', { filling_casing: [{ date: D[0], plannedUnits: 10 }, { date: D[1], plannedUnits: 10, doneUnits: 4 }] })]
  const r = clearPatches(products, new Set([k(0, 0), k(0, 1), k(0, 2)]))
  expect(r.patches).toEqual([
    { ourSku: 'A', step: 'filling_casing', date: D[0], plannedUnits: 0, assignees: [] },
    { ourSku: 'A', step: 'filling_casing', date: D[1], plannedUnits: 0, assignees: [] },
  ])
  expect(r.kept).toBe(1)
})

test('assign: replace vs add', () => {
  expect(assignPatches(new Set([k(0, 0)]), ['u1'], true)).toEqual([{ ourSku: 'A', step: 'filling_casing', date: D[0], assignees: ['u1'] }])
  expect(assignPatches(new Set([k(0, 0)]), ['u1'], false)[0].addAssignees).toBe(true)
})

test('undo: every changed cell back to its earlier plan + people; untouched cells and actuals left alone', () => {
  const before = [product('A', { filling_casing: [{ date: D[0], plannedUnits: 10, assignees: ['u1'] }, { date: D[1], plannedUnits: 5, doneUnits: 5 }] })]
  const after = [product('A', {
    filling_casing: [{ date: D[0], plannedUnits: 20, assignees: ['u1'] }, { date: D[1], plannedUnits: 5, doneUnits: 5 }],   // D[0] pasted over, D[1] untouched
    dispatch: [{ date: D[2], plannedUnits: 7, assignees: ['u2'] }],                                                       // new cell
  })]
  expect(undoPatches(before, after)).toEqual([
    { ourSku: 'A', step: 'dispatch', date: D[2], plannedUnits: 0, assignees: [] },
    { ourSku: 'A', step: 'filling_casing', date: D[0], plannedUnits: 10, assignees: ['u1'] },
  ])
  expect(undoPatches(before, before)).toEqual([])
})

test('prepForDispatch: every other ticked step, same units, the day before; skips planned cells; never before today', () => {
  const r = product('A', { filling_casing: [{ date: '2026-10-19', plannedUnits: 50 }] })
  r.steps.find(s => s.step === 'stickering')!.on = true
  r.steps.find(s => s.step === 'batch_coding')!.on = true
  expect(prepForDispatch(r, '2026-10-20', 300, '2026-10-17')).toEqual([
    { ourSku: 'A', step: 'batch_coding', date: '2026-10-19', plannedUnits: 300, assignees: [], auto: true },
    { ourSku: 'A', step: 'stickering', date: '2026-10-19', plannedUnits: 300, assignees: [], auto: true },
  ])   // filling already planned on the 19th: left alone
  expect(prepForDispatch(r, '2026-10-17', 300, '2026-10-17').map(p => p.date)).toEqual(['2026-10-17', '2026-10-17', '2026-10-17'])
  expect(prepForDispatch(r, '2026-10-20', 0, '2026-10-17')).toEqual([])
})

test('offRhythm: prep on a weekday the family rhythm does not run it; an all-families slot covers pouch prep', () => {
  const r = { ...product('A', {}), familyId: 'F' }
  const prep = [
    { ourSku: 'A', step: 'stickering' as Step, date: '2026-10-19', plannedUnits: 10, assignees: [] },      // Mon
    { ourSku: 'A', step: 'filling_casing' as Step, date: '2026-10-19', plannedUnits: 10, assignees: [] },
  ]
  const work = [{ weekday: 1, familyId: 'all', step: 'stickering' as Step }, { weekday: 3, familyId: 'F', step: 'filling_casing' as Step }, { weekday: 1, familyId: 'G', step: 'filling_casing' as Step }]
  expect(offRhythm(r, prep, work)).toEqual([{ step: 'filling_casing', date: '2026-10-19', runsOn: [3] }])
  expect(offRhythm({ ...r, familyId: null }, prep, work)).toEqual([])
  expect(offRhythm(r, prep, [])).toEqual([])
})

test('offRhythm: a filling slot limited to pack sizes only covers products of those sizes', () => {
  const r = { ...product('A', {}), familyId: 'N', packSizeGrams: 1000 }
  const prep = [{ ourSku: 'A', step: 'filling_casing' as Step, date: '2026-10-19', plannedUnits: 10, assignees: [] }]   // Mon
  const work = [{ weekday: 1, familyId: 'N', step: 'filling_casing' as Step, packSizes: [400, 5000] }, { weekday: 2, familyId: 'N', step: 'filling_casing' as Step, packSizes: [5000, 1000] }]
  expect(offRhythm(r, prep, work)).toEqual([{ step: 'filling_casing', date: '2026-10-19', runsOn: [2] }])
  expect(offRhythm({ ...r, packSizeGrams: 400 }, prep, work)).toEqual([])
})

test('dispatchForFill: a new filling is dispatched the same day, unless that day already has a dispatch', () => {
  const r = product('A', { dispatch: [{ date: '2026-10-20', plannedUnits: 5 }] })
  expect(dispatchForFill(r, '2026-10-19', 300)).toEqual([{ ourSku: 'A', step: 'dispatch', date: '2026-10-19', plannedUnits: 300, assignees: [], auto: true }])
  expect(dispatchForFill(r, '2026-10-20', 300)).toEqual([])
  expect(dispatchForFill(r, '2026-10-19', 0)).toEqual([])
})
