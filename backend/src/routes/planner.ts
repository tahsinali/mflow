import { Router, type Response } from 'express'
import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import { requireAuth, hasRole } from '../middleware/auth'
import { isOptionalStep, isStep, isDateKey, daysBetween, weekStartFor } from '../services/plannerMath'
import { shiftDate } from '../services/attendanceCalendar'
import { buildPlanner, buildDaySheet, plannerToday } from '../services/plannerBoard'
import { parsePatch, applyPatches, moveCell, MAX_BATCH, MAX_UNITS, type PatchError, type MoveError } from '../services/plannerCells'
import { runFill } from '../services/plannerFill'
import { afterPlanWrite } from '../services/plannerAutoFill'
import { planWeek } from '../services/plannerLikeLastWeek'
import { demandTrend, demandTrendRange, isDemandRange, withoutRupees } from '../services/plannerDemandTrend'
import { dispatchOrders } from '../services/plannerDispatch'
import PlanTarget from '../models/PlanTarget'
import { buildProgress } from '../services/plannerProgress'
import PlanTask from '../models/PlanTask'
import PlannerFamily from '../models/PlannerFamily'
import mongoose from 'mongoose'
import { isGuest, normalizeGuest, windowDates } from '../services/plannerMath'
import { SECTION_KEYS, type SectionKey } from '../models/PlanCrew'
import { crewsFor, crewDays, saveCrews, knownGuests, removedNames, renameGuest, setNameRemoved } from '../services/plannerCrews'

// The Task Planner: a standalone daily work plan. Never touches jobs, tasks or stock.
const router = Router()

// Mirrors TASK_PLANNER_ROLES in frontend/src/nav/navItems.ts. Workers only get /my-day. hr added 2026-10-21 (Tahsin):
// they plan people's hours and days off, so they work the planner too.
export const PLANNER_EDIT_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'hr']
// How many days a window shows: 7 unless asked (the Dispatch tab loads 28 and slides as you scroll). Capped so a request
// can't make the planner build months of hours. null = not a valid count.
const windowDays = (v: unknown): number | null => {
  if (v === undefined) return 7
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= 35 ? n : null
}
const canEdit = (res: Response) => PLANNER_EDIT_ROLES.some(r => hasRole(res, r))
// Every white-collar role can SEE the planner (Tahsin 2026-11-20: they land on Incoming demand); the floor (miller, siever,
// packer, housekeeping) cannot. Changing it stays with PLANNER_EDIT_ROLES. Mirrors TASK_PLANNER_ROLES in navItems.ts.
export const PLANNER_VIEW_ROLES = [...PLANNER_EDIT_ROLES, 'accountant', 'auditor', 'analyst', 'quality_manager', 'inventory_manager', 'npd_manager']
const canView = (res: Response) => PLANNER_VIEW_ROLES.some(r => hasRole(res, r))
const STATUS: Record<PatchError, number> = { unknown_product: 404, step_off: 409, done_in_future: 400, unknown_assignee: 400, duplicate_cell: 400, split_cell: 409 }

router.get('/', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.query.start
  if (start !== undefined && !isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  const days = windowDays(req.query.days)
  if (days === null) return res.status(400).json({ error: 'invalid_value' })
  try {
    res.json(await buildPlanner(res.locals.orgId, (start as string | undefined) ?? weekStartFor((await plannerToday(res.locals.orgId)).today), new Date(), days))
  } catch (err) {
    console.error('[planner] load failed', err)
    res.status(500).json({ error: 'planner_load_failed' })
  }
})

// One cell from the editor. Full-cell semantics: planned + people must be sent; doneUnits may be.
router.put('/cells', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const patch = parsePatch(req.body, true)
  if (!patch || patch.plannedUnits === undefined || patch.assignees === undefined || patch.addAssignees !== undefined) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  if (patch.doneUnits === undefined) patch.doneUnits = null
  try {
    const r = await applyPatches(res.locals.orgId, res.locals.uid, [patch])
    if (r.skipped.length) { const e = r.skipped[0].error; return res.status(STATUS[e]).json({ error: e }) }
    await afterPlanWrite(res.locals.orgId, res.locals.uid, [patch])
    res.json({ ok: true })
  } catch (err) {
    console.error('[planner] cell save failed', err)
    res.status(500).json({ error: 'planner_cell_failed' })
  }
})

// Paste / bulk assign / clear / undo: one request, one write per cell. Never writes actuals.
router.post('/cells/batch', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.cells
  if (!Array.isArray(raw)) return res.status(400).json({ error: 'invalid_value' })
  if (raw.length > MAX_BATCH) return res.status(400).json({ error: 'too_many_cells' })
  const patches = raw.map(c => parsePatch(c, false))
  const bad = patches.findIndex(p => p === null)
  if (bad >= 0) return res.status(400).json({ error: 'invalid_value', index: bad })
  try {
    const out = await applyPatches(res.locals.orgId, res.locals.uid, patches as NonNullable<typeof patches[number]>[])
    await afterPlanWrite(res.locals.orgId, res.locals.uid, patches as NonNullable<typeof patches[number]>[])
    res.json(out)
  } catch (err) {
    console.error('[planner] batch failed', err)
    res.status(500).json({ error: 'planner_cell_failed' })
  }
})

// Move a line to another day: what is left of it (carry over / pull earlier). See moveCell.
const MOVE_STATUS: Record<MoveError, number> = { ...STATUS, not_found: 404, nothing_to_move: 409, move_to_past: 400, same_day: 400 }
router.post('/cells/move', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { ourSku, step, from, to } = req.body ?? {}
  if (typeof ourSku !== 'string' || !ourSku || !isStep(step) || !isDateKey(from) || !isDateKey(to)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await moveCell(res.locals.orgId, res.locals.uid, { ourSku, step, from, to })
    if ('error' in r) return res.status(MOVE_STATUS[r.error]).json({ error: r.error })
    await afterPlanWrite(res.locals.orgId, res.locals.uid, [{ ourSku, step }])
    res.json(r)
  } catch (err) { console.error('[planner] move failed', err); res.status(500).json({ error: 'planner_cell_failed' }) }
})

// One person's own target on a line (+ Add, paste): a line one other person is on splits — each their own target and
// count; a crew line (two or more on one count) takes them into the crew. 0 = take their share off.
router.post('/cells/share', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const patch = parsePatch({ ourSku: b.ourSku, step: b.step, date: b.date, share: { person: b.person, plannedUnits: b.plannedUnits } }, false)
  if (!patch) return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await applyPatches(res.locals.orgId, res.locals.uid, [patch])
    if (r.skipped.length) { const e = r.skipped[0].error; return res.status(STATUS[e]).json({ error: e }) }
    await afterPlanWrite(res.locals.orgId, res.locals.uid, [patch])
    res.json({ ok: true })
  } catch (err) { console.error('[planner] share failed', err); res.status(500).json({ error: 'planner_cell_failed' }) }
})

// Done counts from the printed day sheet: actuals only, nothing else on the cell changes.
router.post('/cells/done', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.cells
  if (!Array.isArray(raw) || raw.length > MAX_BATCH) return res.status(400).json({ error: 'invalid_value' })
  const patches = raw.map(c => {
    const p = parsePatch(c, true)
    return p && p.doneUnits !== undefined && p.plannedUnits === undefined && p.assignees === undefined ? p : null
  })
  if (patches.some(p => p === null)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const out = await applyPatches(res.locals.orgId, res.locals.uid, patches as NonNullable<typeof patches[number]>[])
    await afterPlanWrite(res.locals.orgId, res.locals.uid, patches as NonNullable<typeof patches[number]>[])
    res.json(out)
  } catch (err) { console.error('[planner] done counts failed', err); res.status(500).json({ error: 'planner_cell_failed' }) }
})

// Tick / untick an optional step. Unticking removes that step's plan for today and later; past days
// keep their cells, because an entered actual is history.
router.patch('/products/:ourSku/steps', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { step, on } = req.body ?? {}
  if (!isOptionalStep(step) || typeof on !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  const ourSku = String(req.params.ourSku)
  try {
    const p = await PlannerProduct.findOneAndUpdate(
      { orgId, ourSku }, on ? { $addToSet: { optionalSteps: step } } : { $pull: { optionalSteps: step } }, { new: true },
    ).lean() as any
    if (!p) return res.status(404).json({ error: 'unknown_product' })
    let removedCells = 0
    if (!on) {
      const { today } = await plannerToday(orgId)
      removedCells = (await PlanCell.deleteMany({ orgId, ourSku, step, date: { $gte: today } })).deletedCount ?? 0
    }
    await afterPlanWrite(orgId, res.locals.uid, [{ ourSku, step: 'filling_casing' }])
    res.json({ optionalSteps: p.optionalSteps, removedCells })
  } catch (err) {
    console.error('[planner] step toggle failed', err)
    res.status(500).json({ error: 'planner_step_failed' })
  }
})

// Plan the week: the 7 days from `start` with the open orders' quantities and the crews of the 7 days before
// (from 'last_week') or of the weekly rhythm (from 'rhythm'). apply false = the preview (overtime, uncovered work,
// people on a day off); true = write it.
router.post('/plan-week', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { start, apply, from } = req.body ?? {}
  if (!isDateKey(start) || typeof apply !== 'boolean' || !['last_week', 'rhythm'].includes(from)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const out = await planWeek(res.locals.orgId, res.locals.uid, start, new Date(), !apply, from)
    if (apply) await afterPlanWrite(res.locals.orgId, res.locals.uid, 'all')
    res.json(out)
  }
  catch (err) { console.error('[planner] plan week failed', err); res.status(500).json({ error: 'planner_fill_failed' }) }
})

// Fill from rhythm (rhythm plan, decision 5): the 7 days from `start`, today onward.
router.post('/fill', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.body?.start
  if (!isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  try {
    const out = await runFill(res.locals.orgId, res.locals.uid, start)
    await afterPlanWrite(res.locals.orgId, res.locals.uid, 'all')
    res.json(out)
  }
  catch (err) { console.error('[planner] fill failed', err); res.status(500).json({ error: 'planner_fill_failed' }) }
})

// ---- tasks with no product (routine, material orders) ----------------------------------------------
// undefined (not sent), null (not entered) or a whole count.
const okCount = (v: unknown) => v === undefined || v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000_000)
const taskDto = (t: any) => ({ id: String(t._id), date: t.date, kind: t.kind, task: t.task, assignees: t.assignees ?? [], hours: t.hours ?? 0, familyId: t.familyId ?? null, material: t.material ?? null, neededBy: t.neededBy ?? null, forStart: t.forStart ?? null, units: t.units ?? null, doneUnits: t.doneUnits ?? null, fromRhythm: t.source === 'rhythm', bySystem: t.source === 'rhythm' || t.source === 'auto', done: !!t.done })
function taskPeople(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 30) return null
  const out: string[] = []
  for (const a of raw) {
    if (typeof a !== 'string' || !a || a.length > 128) return null
    const v = isGuest(a) ? normalizeGuest(a) : a
    if (!v) return null
    if (!out.includes(v)) out.push(v)
  }
  return out
}
const okHours = (h: unknown): h is number => typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 24
const okText = (t: unknown): t is string => typeof t === 'string' && t.trim().length > 0 && t.trim().length <= 120

router.post('/tasks', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const assignees = taskPeople(b.assignees)
  if (!isDateKey(b.date) || !okText(b.task) || !okHours(b.hours) || !assignees) return res.status(400).json({ error: 'invalid_value' })
  try { res.json(taskDto(await PlanTask.create({ orgId: res.locals.orgId, date: b.date, kind: 'routine', task: b.task.trim(), assignees, hours: b.hours, updatedBy: res.locals.uid }))) }
  catch (err) { console.error('[planner] task create failed', err); res.status(500).json({ error: 'planner_task_failed' }) }
})

// Edit / tick done. An edit takes a rhythm task over (a refill keeps it). date (optional): move it to another
// day — carry an unfinished task over, or pull it earlier (Tahsin 2026-10-18).
router.put('/tasks/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const assignees = taskPeople(b.assignees)
  if (!mongoose.isValidObjectId(req.params.id) || !okText(b.task) || !okHours(b.hours) || !assignees || typeof b.done !== 'boolean'
    || (b.date !== undefined && !isDateKey(b.date)) || !okCount(b.units) || !okCount(b.doneUnits)) return res.status(400).json({ error: 'invalid_value' })
  try {
    // A counted task (target + actual): done = an actual has been entered.
    const counted = b.units !== undefined ? { units: b.units, doneUnits: b.doneUnits ?? null, done: b.doneUnits != null } : {}
    const t = await PlanTask.findOneAndUpdate({ orgId: res.locals.orgId, _id: req.params.id },
      { $set: { task: b.task.trim(), assignees, hours: b.hours, done: b.done, ...counted, updatedBy: res.locals.uid, ...(b.date ? { date: b.date } : {}) }, $unset: { source: 1 } }, { new: true }).lean()
    if (!t) return res.status(404).json({ error: 'not_found' })
    res.json(taskDto(t))
  } catch (err) { console.error('[planner] task save failed', err); res.status(500).json({ error: 'planner_task_failed' }) }
})

router.patch('/tasks/:id/done', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id) || typeof req.body?.done !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  try {
    const t = await PlanTask.findOneAndUpdate({ orgId: res.locals.orgId, _id: req.params.id }, { $set: { done: req.body.done, updatedBy: res.locals.uid } }, { new: true }).lean()
    if (!t) return res.status(404).json({ error: 'not_found' })
    res.json(taskDto(t))
  } catch (err) { console.error('[planner] task done failed', err); res.status(500).json({ error: 'planner_task_failed' }) }
})

// A counted task's actual (Stickering / Batch-coding): doneUnits = how many were done, null = clear it.
router.patch('/tasks/:id/count', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const doneUnits = req.body?.doneUnits
  if (!mongoose.isValidObjectId(req.params.id) || doneUnits === undefined || !okCount(doneUnits)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const t = await PlanTask.findOneAndUpdate({ orgId: res.locals.orgId, _id: req.params.id, units: { $ne: null } },
      { $set: { doneUnits, done: doneUnits != null, updatedBy: res.locals.uid } }, { new: true }).lean()
    if (!t) return res.status(404).json({ error: 'not_found' })
    res.json(taskDto(t))
  } catch (err) { console.error('[planner] task count failed', err); res.status(500).json({ error: 'planner_task_failed' }) }
})

router.delete('/tasks/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await PlanTask.deleteOne({ orgId: res.locals.orgId, _id: req.params.id })
    if (!r.deletedCount) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) { console.error('[planner] task delete failed', err); res.status(500).json({ error: 'planner_task_failed' }) }
})

// A family's Raw / Pack box for the window starting `start` (rhythm plan, decision 8). Ticking raises an order
// task for the family's buyer, today, needed by the day before the family's first filling in the window.
router.post('/families/:id/material', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { material, start, on, what } = req.body ?? {}
  if (!mongoose.isValidObjectId(req.params.id) || !['raw', 'pack'].includes(material) || !isDateKey(start) || typeof on !== 'boolean'
    || (what !== undefined && what !== null && (typeof what !== 'string' || what.length > 80))) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    const fam = await PlannerFamily.findOne({ orgId, _id: req.params.id }).lean() as any
    if (!fam) return res.status(404).json({ error: 'not_found' })
    const key = { orgId, familyId: String(fam._id), material, forStart: start, kind: 'order' as const }
    if (!on) { await PlanTask.deleteMany({ ...key, done: false }); return res.json({ ok: true, task: null }) }
    const existing = await PlanTask.findOne(key).lean()
    if (existing) return res.json({ ok: true, task: taskDto(existing) })
    const { today } = await plannerToday(orgId)
    const dates = windowDates(start)
    const skus = (await PlannerProduct.find({ orgId, familyId: String(fam._id) }).select('ourSku').lean()).map((p: any) => p.ourSku)
    const first = skus.length ? await PlanCell.findOne({ orgId, ourSku: { $in: skus }, step: 'filling_casing', date: { $gte: [dates[0], today].sort()[1], $lte: dates[6] }, plannedUnits: { $gt: 0 } }).sort({ date: 1 }).lean() as any : null
    const neededBy = first ? shiftDate(first.date, -1) : null
    const buyer = material === 'raw' ? fam.buyers?.raw : fam.buyers?.pack
    const label = `ORDER ${what?.trim() || (material === 'raw' ? 'raw material' : 'packing material')} for ${fam.name}`
    const t = await PlanTask.create({ ...key, date: today, task: label, assignees: buyer ? [buyer] : [], hours: 0.5, neededBy, source: 'auto', updatedBy: res.locals.uid })
    res.json({ ok: true, task: taskDto(t) })
  } catch (err) { console.error('[planner] material box failed', err); res.status(500).json({ error: 'planner_task_failed' }) }
})

// Edited Needed counts on the Work tab, for one window. Anything not listed still uses its PO quantity.
router.get('/targets', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.query.start
  if (!isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  try {
    const rows = await PlanTarget.find({ orgId: res.locals.orgId, windowStart: start }).select('ourSku step units').lean() as any[]
    res.json(rows.map(r => ({ ourSku: r.ourSku, step: r.step, units: r.units })))
  } catch (err) { console.error('[planner] targets failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

// units null = back to the PO quantity.
router.put('/targets', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { ourSku, step, start, units } = req.body ?? {}
  if (typeof ourSku !== 'string' || !ourSku.trim() || ourSku.length > 200) return res.status(400).json({ error: 'invalid_value' })
  if (step !== 'stickering' && step !== 'batch_coding') return res.status(400).json({ error: 'invalid_value' })
  if (!isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  if (units !== null && !(Number.isFinite(units) && units >= 0 && units <= MAX_UNITS)) return res.status(400).json({ error: 'invalid_value' })
  const key = { orgId: res.locals.orgId, ourSku, step, windowStart: start }
  try {
    if (units === null) await PlanTarget.deleteOne(key)
    else await PlanTarget.updateOne(key, { $set: { units: Math.round(units), updatedBy: res.locals.uid } }, { upsert: true })
    res.json({ ok: true })
  } catch (err) { console.error('[planner] target save failed', err); res.status(500).json({ error: 'planner_cell_failed' }) }
})

// ---- the Work tab's Who row (crews, stage 3) ---------------------------------------------------------
router.get('/crews', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.query.start
  if (!isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  const days = windowDays(req.query.days)
  if (days === null) return res.status(400).json({ error: 'invalid_value' })
  try { res.json(await crewsFor(res.locals.orgId, windowDates(start, days))) }
  catch (err) { console.error('[planner] crews failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

// One section's crew on one or more days (today and later). skipOffs: Same all week, which leaves each employee off
// on their HR weekly off day. Empty assignees clears the crew. The crew is copied onto that section's cells.
router.put('/crews', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { section, dates, assignees: raw, skipOffs } = req.body ?? {}
  const assignees = taskPeople(raw)
  if (!(SECTION_KEYS as readonly unknown[]).includes(section) || !Array.isArray(dates) || !dates.length || dates.length > 14
    || !dates.every(isDateKey) || new Set(dates).size !== dates.length || !assignees || (skipOffs !== undefined && typeof skipOffs !== 'boolean')) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  const orgId = res.locals.orgId as string
  try {
    const { today } = await plannerToday(orgId)
    const r = await crewDays(orgId, today, dates as string[], assignees, !!skipOffs)
    if ('error' in r) return res.status(400).json({ error: r.error })
    const saved = await saveCrews(orgId, res.locals.uid, section as SectionKey, r.days)
    res.json({ days: r.days, cells: saved.cells })
  } catch (err) { console.error('[planner] crew save failed', err); res.status(500).json({ error: 'planner_cell_failed' }) }
})

// Names of people not in MFlow: what the Who row suggests, and the ones Setup took off. Rename and remove are for
// managers (Tahsin 2026-11-06); anyone who plans can add a name from the Who row.
const NAME_ROLES = ['plant_manager', 'ops_manager']
router.get('/names', requireAuth, async (_req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId as string
  try {
    const { today } = await plannerToday(orgId)
    const [guests, removed] = await Promise.all([knownGuests(orgId, today), removedNames(orgId)])
    res.json({ guests, removed, canManage: NAME_ROLES.some(r => hasRole(res, r)) })
  } catch (err) { console.error('[planner] names failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

router.post('/names/rename', requireAuth, async (req, res) => {
  if (!NAME_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { from, to } = req.body ?? {}
  const f = typeof from === 'string' && isGuest(from) ? normalizeGuest(from) : null
  if (!f || typeof to !== 'string' || !to.trim()) return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await renameGuest(res.locals.orgId, f, to)
    if ('error' in r) return res.status(r.error === 'not_found' ? 404 : 400).json({ error: r.error })
    res.json(r)
  } catch (err) { console.error('[planner] rename failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// removed false = put a removed name back on the suggestions.
router.post('/names/remove', requireAuth, async (req, res) => {
  if (!NAME_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { name, removed } = req.body ?? {}
  const n = typeof name === 'string' && isGuest(name) ? normalizeGuest(name) : null
  if (!n || typeof removed !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  try { await setNameRemoved(res.locals.orgId, n, removed); res.json({ ok: true }) }
  catch (err) { console.error('[planner] remove name failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// Every order due in a window, shipped or not: the Dispatch tab's Ordered and Shipped.
router.get('/dispatch-orders', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.query.start
  if (!isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  const days = windowDays(req.query.days)
  if (days === null) return res.status(400).json({ error: 'invalid_value' })
  try { res.json(await dispatchOrders(res.locals.orgId, start, new Date(), days, req.query.outside === '1')) }
  catch (err) { console.error('[planner] dispatch orders failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

// Progress: packed vs planned and dispatched over [from, to] (default yesterday), and open orders on track.
router.get('/demand-trend', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  // range = Last 7 / 15 / 30 days or MTD, windows ending today (Incoming demand's picker); start = the old weekly form.
  const { range, start } = req.query
  if (range !== undefined && !isDemandRange(range)) return res.status(400).json({ error: 'invalid_value' })
  if (range === undefined && !isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  try {
    const weeks = range !== undefined ? await demandTrendRange(res.locals.orgId, range) : await demandTrend(res.locals.orgId, start as string)
    // ₹ (Tahsin 2026-12-11): plant manager only — stripped here, so no other role's browser ever receives it.
    res.json(hasRole(res, 'plant_manager') ? weeks : withoutRupees(weeks))
  }
  catch (err) { console.error('[planner] demand trend failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

router.get('/progress', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  // `start` = the planner's 7-day window (the grid's start date); from / to kept for a page loaded before it.
  const { from, to, start } = req.query
  if ((from !== undefined && !isDateKey(from)) || (to !== undefined && !isDateKey(to)) || (start !== undefined && !isDateKey(start))) return res.status(400).json({ error: 'invalid_date' })
  try {
    const { today } = await plannerToday(res.locals.orgId)
    const f = (start as string | undefined) ?? (from as string | undefined) ?? shiftDate(today, -1)
    const t = start ? shiftDate(start as string, 6) : (to as string | undefined) ?? f
    if (t < f || daysBetween(f, t) > 31) return res.status(400).json({ error: 'invalid_date' })
    // canClose: closing a PO from Progress is the Dispatcher's close action (challans CHALLAN_ROLES).
    // ₹ per order line: plant manager only (Tahsin 2026-12-11) — not even counted for anyone else, and dropped again
    // here as a second guard.
    const pm = hasRole(res, 'plant_manager')
    const p = await buildProgress(res.locals.orgId, f, t, new Date(), pm)
    if (!pm) for (const r of p.runs) for (const i of r.items) { delete i.orderedValue; delete i.unpriced }
    res.json({ ...p, canClose: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'].some(r => hasRole(res, r)) })
  } catch (err) { console.error('[planner] progress failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

router.get('/day-sheet', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  if (!isDateKey(req.query.date)) return res.status(400).json({ error: 'invalid_date' })
  try { res.json(await buildDaySheet(res.locals.orgId, req.query.date)) }
  catch (err) { console.error('[planner] day sheet failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

// A worker's own sheet. Any signed-in user; only ever their own uid.
router.get('/my-day', requireAuth, async (req, res) => {
  const q = req.query.date
  if (q !== undefined && !isDateKey(q)) return res.status(400).json({ error: 'invalid_date' })
  try {
    const date = (q as string | undefined) ?? (await plannerToday(res.locals.orgId)).today
    const sheet = await buildDaySheet(res.locals.orgId, date, res.locals.uid)
    res.json({ date, tasks: sheet.people[0]?.tasks ?? [], other: sheet.people[0]?.other ?? [], crews: sheet.people[0]?.crews ?? [] })
  } catch (err) { console.error('[planner] my day failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

export default router
