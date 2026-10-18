import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import { makeUser } from './test/http'
import { parsePatch, applyPatches, weekCopyPatches } from './services/plannerCells'
import type { Step } from './services/plannerMath'

const ORG = 'planner-cells'
const NOW = new Date('2026-10-15T06:00:00Z')   // today = 2026-10-15 IST
const base = { ourSku: 'MS-A', step: 'filling_casing' as const }

async function setup() {
  await connectDB()
  await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-A', displayName: 'A', optionalSteps: ['mixing'] })
  const mk = async (name: string, leftOn?: string) => {
    const u = await makeUser(ORG, { displayName: name, joinedOn: new Date('2026-01-01'), ...(leftOn ? { leftOn: new Date(leftOn) } : {}) })
    await WorkerWage.create({ orgId: ORG, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed' })
    return String(u.get('firebaseUid'))
  }
  return { a: await mk('A'), b: await mk('B'), gone: await mk('Gone', '2026-10-10') }
}
const get = (date: string, step: Step = 'filling_casing') => PlanCell.findOne({ orgId: ORG, ourSku: 'MS-A', step, date }).lean() as Promise<any>

test('parsePatch allowlist', () => {
  expect(parsePatch({ ...base, date: '2026-10-15', plannedUnits: 5, orgId: 'evil', updatedBy: 'x' }, false)).toEqual({ ...base, date: '2026-10-15', plannedUnits: 5 })
  expect(parsePatch({ ...base, date: '2026-10-15', doneUnits: 3 }, false)).toBeNull()       // bulk never writes actuals
  expect(parsePatch({ ...base, date: '2026-10-15', doneUnits: 3 }, true)).toMatchObject({ doneUnits: 3 })
  expect(parsePatch({ ...base, date: '2026-10-15', plannedUnits: -1 }, true)).toBeNull()
  expect(parsePatch({ ...base, date: '2026-10-15', plannedUnits: 1.5 }, true)).toBeNull()
  expect(parsePatch({ ...base, step: 'milling', date: '2026-10-15' }, true)).toBeNull()
  expect(parsePatch({ ...base, date: '15/10/2026' }, true)).toBeNull()
  expect(parsePatch({ ...base, date: '2026-10-15', assignees: ['u', 'u'] }, true)).toMatchObject({ assignees: ['u'] })
})

test('partial patches keep untouched fields; clear keeps a cell with an actual; empty cells are deleted', async () => {
  const { a, b } = await setup()
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', plannedUnits: 100, assignees: [a], doneUnits: 80 }], NOW)
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', plannedUnits: 120 }], NOW)                        // Excel paste: counts only
  expect(await get('2026-10-14')).toMatchObject({ plannedUnits: 120, assignees: [a], doneUnits: 80, updatedBy: 'mgr' })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', assignees: [b], addAssignees: true }], NOW)
  expect((await get('2026-10-14')).assignees).toEqual([a, b])
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', assignees: [b] }], NOW)                           // replace
  expect((await get('2026-10-14')).assignees).toEqual([b])
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', plannedUnits: 0, assignees: [] }], NOW)            // clear
  expect(await get('2026-10-14')).toMatchObject({ plannedUnits: 0, assignees: [], doneUnits: 80 })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-16', plannedUnits: 10 }], NOW)
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-16', plannedUnits: 0, assignees: [] }], NOW)
  expect(await get('2026-10-16')).toBeNull()
})

test('per-cell rejections are reported, the rest still apply', async () => {
  const { a, gone } = await setup()
  const r = await applyPatches(ORG, 'mgr', [
    { ...base, date: '2026-10-16', plannedUnits: 50 },                        // ok
    { ourSku: 'MS-NOPE', step: 'dispatch', date: '2026-10-16', plannedUnits: 1 },
    { ourSku: 'MS-A', step: 'stickering', date: '2026-10-16', plannedUnits: 1 },  // optional, not ticked
    { ourSku: 'MS-A', step: 'mixing', date: '2026-10-16', plannedUnits: 1 },      // optional, ticked → ok
    { ...base, date: '2026-10-16', doneUnits: 5 },                            // future actual
    { ...base, date: '2026-10-17', assignees: ['not-a-worker'] },
    { ...base, date: '2026-10-17', assignees: [gone] },                       // left 10 Oct
    { ...base, date: '2026-10-09', assignees: [gone, a] },                    // still employed on the 9th → ok
    { ...base, date: '2026-10-16', plannedUnits: 60 },                        // same cell twice in one batch
  ], NOW)
  expect(r.applied).toBe(3)
  expect(r.skipped).toEqual([
    { index: 1, error: 'unknown_product' }, { index: 2, error: 'step_off' }, { index: 4, error: 'done_in_future' },
    { index: 5, error: 'unknown_assignee' }, { index: 6, error: 'unknown_assignee' }, { index: 8, error: 'duplicate_cell' },
  ])
  expect((await get('2026-10-16')).plannedUnits).toBe(50)
  expect(await applyPatches(ORG, 'mgr', [], NOW)).toEqual({ applied: 0, skipped: [] })
})

test('weekCopyPatches: same weekday a week on; counts optional; keeps planned cells unless replace; skips past days and products with no open orders', () => {
  const w = (ourSku: string, step: any, date: string, plannedUnits: number, assignees: string[] = []) => ({ ourSku, step, date, plannedUnits, assignees })
  // Window Mon 12 → Sun 18, today Thu 15; source = Mon 5 → Sun 11.
  const source = [
    w('MS-A', 'filling_casing', '2026-10-08', 100, ['u1']),   // → Thu 15 (today)
    w('MS-A', 'dispatch', '2026-10-09', 50),                   // → Fri 16, no people
    w('MS-A', 'filling_casing', '2026-10-10', 70, ['u2']),    // → Sat 17, already planned there
    w('MS-A', 'filling_casing', '2026-10-05', 10, ['u1']),    // → Mon 12, before today
    w('MS-GONE', 'dispatch', '2026-10-09', 5),                 // no open orders now
  ]
  const target = [w('MS-A', 'filling_casing', '2026-10-17', 30, ['u3'])]
  const o = { from: '2026-10-05', to: '2026-10-12', today: '2026-10-15', inPlan: new Set(['MS-A']) }
  expect(weekCopyPatches(source, target, { ...o, withCounts: true, replace: false })).toEqual({
    patches: [
      { ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', plannedUnits: 100, assignees: ['u1'] },
      { ourSku: 'MS-A', step: 'dispatch', date: '2026-10-16', plannedUnits: 50, assignees: [] },
    ],
    kept: 1, past: 1, notInPlan: 1,
  })
  // People only + overwrite: a cell with no people has nothing to copy; the planned Sat 17 is replaced.
  expect(weekCopyPatches(source, target, { ...o, withCounts: false, replace: true })).toEqual({
    patches: [
      { ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', assignees: ['u1'] },
      { ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-17', assignees: ['u2'] },
    ],
    kept: 0, past: 1, notInPlan: 0,
  })
})

test('people not in MFlow: assigned by name, never roster-checked; a blank name is malformed', async () => {
  const { a } = await setup()
  expect(parsePatch({ ...base, date: '2026-10-16', assignees: ['name:  Ravi   K '] }, false)).toMatchObject({ assignees: ['name:Ravi K'] })
  expect(parsePatch({ ...base, date: '2026-10-16', assignees: ['name:   '] }, false)).toBeNull()
  const r = await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-16', plannedUnits: 10, assignees: [a, 'name:Ravi K'] }], NOW)
  expect(r).toEqual({ applied: 1, skipped: [] })
  expect((await get('2026-10-16')).assignees).toEqual([a, 'name:Ravi K'])
})

test('who made it: auto-planned keeps source auto; a done count keeps it; a hand edit clears it', async () => {
  await setup()
  const date = '2026-10-15'
  await applyPatches(ORG, 'mgr', [{ ...base, date, plannedUnits: 50, assignees: [], auto: true }], NOW)
  expect((await get(date)).source).toBe('auto')
  await applyPatches(ORG, 'mgr', [{ ...base, date, doneUnits: 40 }], NOW)                 // output recorded, plan untouched
  expect(await get(date)).toMatchObject({ source: 'auto', plannedUnits: 50, doneUnits: 40 })
  await applyPatches(ORG, 'mgr', [{ ...base, date, plannedUnits: 60 }], NOW)               // a person changed the plan
  expect((await get(date)).source).toBeUndefined()
  expect(parsePatch({ ...base, date, auto: 'yes' }, false)).toBeNull()
})

test('moveCell carries over what is left, adds to the to-day, keeps the done part as history', async () => {
  const { a, b, gone } = await setup()
  const { moveCell } = await import('./services/plannerCells')
  // Yesterday: planned 100, done 60, A on it. Tomorrow already has 20 with B.
  await applyPatches(ORG, 'mgr', [
    { ...base, date: '2026-10-14', plannedUnits: 100, assignees: [a], doneUnits: 60 },
    { ...base, date: '2026-10-16', plannedUnits: 20, assignees: [b] },
  ], NOW)
  const r: any = await moveCell(ORG, 'mgr', { ...base, from: '2026-10-14', to: '2026-10-16' }, NOW)
  expect(r).toMatchObject({ moved: 40, to: '2026-10-16' })
  expect(await get('2026-10-14')).toMatchObject({ plannedUnits: 60, doneUnits: 60, assignees: [a] })
  expect(await get('2026-10-16')).toMatchObject({ plannedUnits: 60, assignees: [b, a] })
  // Pull earlier, no count: the whole plan moves and the from-day goes.
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-20', plannedUnits: 50, assignees: [a] }], NOW)
  expect(await moveCell(ORG, 'mgr', { ...base, from: '2026-10-20', to: '2026-10-15' }, NOW)).toMatchObject({ moved: 50 })
  expect(await get('2026-10-20')).toBeNull()
  expect(await get('2026-10-15')).toMatchObject({ plannedUnits: 50, assignees: [a] })
  // Refusals move nothing.
  expect(await moveCell(ORG, 'mgr', { ...base, from: '2026-10-14', to: '2026-10-13' }, NOW)).toEqual({ error: 'move_to_past' })
  expect(await moveCell(ORG, 'mgr', { ...base, from: '2026-10-14', to: '2026-10-14' }, NOW)).toEqual({ error: 'same_day' })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-13', plannedUnits: 30, doneUnits: 30, assignees: [a] }], NOW)
  expect(await moveCell(ORG, 'mgr', { ...base, from: '2026-10-13', to: '2026-10-17' }, NOW)).toEqual({ error: 'nothing_to_move' })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-09', plannedUnits: 10, assignees: [gone] }], NOW)
  expect(await moveCell(ORG, 'mgr', { ...base, from: '2026-10-09', to: '2026-10-17' }, NOW)).toEqual({ error: 'unknown_assignee' })
  expect(await get('2026-10-09')).toMatchObject({ plannedUnits: 10, assignees: [gone] })
})
