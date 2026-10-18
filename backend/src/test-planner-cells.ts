import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import { makeUser } from './test/http'
import { parsePatch, applyPatches } from './services/plannerCells'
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

test('nextCell: a second person on a one-person line splits it; crew lines take them in; split lines change per person', async () => {
  const { nextCell } = await import('./services/plannerCells')
  const base = { ourSku: 'MS-A', step: 'stickering' as const, date: '2026-10-15' }
  const devi = { plannedUnits: 350, doneUnits: null, assignees: ['devi'], shares: [] }
  // Vedika's own 350 next to Devi's: two shares, the line totals 700.
  const split = nextCell(devi, { ...base, share: { person: 'vedika', plannedUnits: 350 } }) as any
  expect(split).toEqual({ plannedUnits: 700, doneUnits: null, assignees: ['devi', 'vedika'], shares: [
    { person: 'devi', plannedUnits: 350, doneUnits: null }, { person: 'vedika', plannedUnits: 350, doneUnits: null }] })
  // Each counts their own; the line's count is the sum of what is counted.
  const counted = nextCell(split, { ...base, doneUnits: 300, person: 'devi' }) as any
  expect(counted).toMatchObject({ doneUnits: 300, shares: [{ person: 'devi', doneUnits: 300 }, { person: 'vedika', doneUnits: null }] })
  // Whole-line count: done as planned / none / not entered work; anything else must be per person.
  expect(nextCell(split, { ...base, doneUnits: 700 })).toMatchObject({ doneUnits: 700, shares: [{ doneUnits: 350 }, { doneUnits: 350 }] })
  expect(nextCell(split, { ...base, doneUnits: 500 })).toBe('split_cell')
  // A whole-line plan change is refused; clear removes the split; saved unchanged is kept.
  expect(nextCell(split, { ...base, plannedUnits: 800, assignees: ['devi', 'vedika'] })).toBe('split_cell')
  expect(nextCell(split, { ...base, plannedUnits: 0, assignees: [] })).toEqual({ plannedUnits: 0, doneUnits: null, assignees: [], shares: [] })
  expect(nextCell(split, { ...base, plannedUnits: 700, assignees: ['vedika', 'devi'] })).toEqual(split)
  // Taking one share to 0 leaves a plain one-person line again.
  expect(nextCell(split, { ...base, share: { person: 'vedika', plannedUnits: 0 } })).toEqual({ plannedUnits: 350, doneUnits: null, assignees: ['devi'], shares: [] })
  // A crew line (two on one count) takes a third person into the crew, plan unchanged.
  expect(nextCell({ plannedUnits: 600, doneUnits: null, assignees: ['mithun', 'navratan'], shares: [] }, { ...base, share: { person: 'bharat', plannedUnits: 600 } }))
    .toEqual({ plannedUnits: 600, doneUnits: null, assignees: ['mithun', 'navratan', 'bharat'], shares: [] })
})

test('split lines in the store: share route, per-person count, move carries each leftover', async () => {
  const { a, b } = await setup()
  const { moveCell } = await import('./services/plannerCells')
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-15', plannedUnits: 300, assignees: [a] }], NOW)
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-15', share: { person: b, plannedUnits: 200 } }], NOW)
  expect(await get('2026-10-15')).toMatchObject({ plannedUnits: 500, assignees: [a, b], shares: [{ person: a, plannedUnits: 300 }, { person: b, plannedUnits: 200 }] })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-15', doneUnits: 250, person: a }], NOW)
  const r = await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-15', plannedUnits: 900 }], NOW)
  expect(r.skipped).toEqual([{ index: 0, error: 'split_cell' }])
  // Move: A's 50 left and B's 200 go to the 16th as their own shares; the 15th keeps A's 250 done.
  expect(await moveCell(ORG, 'mgr', { ...base, from: '2026-10-15', to: '2026-10-16' }, NOW)).toMatchObject({ moved: 250 })
  expect(await get('2026-10-16')).toMatchObject({ plannedUnits: 250, shares: [{ person: a, plannedUnits: 50 }, { person: b, plannedUnits: 200 }] })
  expect(await get('2026-10-15')).toMatchObject({ plannedUnits: 250, doneUnits: 250, assignees: [a], shares: [] })
})
