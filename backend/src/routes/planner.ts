import { Router, type Response } from 'express'
import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import { requireAuth, hasRole } from '../middleware/auth'
import { isOptionalStep, isDateKey, daysBetween } from '../services/plannerMath'
import { buildPlanner, buildDaySheet, plannerToday } from '../services/plannerBoard'
import { parsePatch, applyPatches, copyWeek, MAX_BATCH, type PatchError } from '../services/plannerCells'

// The Task Planner: a standalone daily work plan. Never touches jobs, tasks or stock.
const router = Router()

// Mirrors PLANNER_ROLES in frontend/src/nav/navItems.ts. Workers only get /my-day.
export const PLANNER_EDIT_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const canEdit = (res: Response) => PLANNER_EDIT_ROLES.some(r => hasRole(res, r))
const STATUS: Record<PatchError, number> = { unknown_product: 404, step_off: 409, done_in_future: 400, unknown_assignee: 400, duplicate_cell: 400 }

router.get('/', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.query.start
  if (start !== undefined && !isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  try {
    res.json(await buildPlanner(res.locals.orgId, start as string | undefined))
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
    res.json(await applyPatches(res.locals.orgId, res.locals.uid, patches as NonNullable<typeof patches[number]>[]))
  } catch (err) {
    console.error('[planner] batch failed', err)
    res.status(500).json({ error: 'planner_cell_failed' })
  }
})

// Copy a whole week's plan forward (Decision 7). Whole weeks only, so Monday lands on Monday.
router.post('/copy-week', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { from, to, withCounts, replace } = req.body ?? {}
  if (!isDateKey(from) || !isDateKey(to) || typeof withCounts !== 'boolean' || typeof replace !== 'boolean') {
    return res.status(400).json({ error: 'invalid_value' })
  }
  const gap = daysBetween(from, to)
  if (gap < 7 || gap % 7 !== 0) return res.status(400).json({ error: 'invalid_value' })
  try {
    res.json(await copyWeek(res.locals.orgId, res.locals.uid, { from, to, withCounts, replace }))
  } catch (err) {
    console.error('[planner] copy week failed', err)
    res.status(500).json({ error: 'planner_copy_failed' })
  }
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
    res.json({ optionalSteps: p.optionalSteps, removedCells })
  } catch (err) {
    console.error('[planner] step toggle failed', err)
    res.status(500).json({ error: 'planner_step_failed' })
  }
})

router.get('/day-sheet', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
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
    res.json({ date, tasks: sheet.people[0]?.tasks ?? [] })
  } catch (err) { console.error('[planner] my day failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

export default router
