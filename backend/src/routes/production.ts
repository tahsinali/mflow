import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasRole } from '../middleware/auth'
import { recordProductionRun, openGrainLotsForVariety, type GrainConditionInput } from '../services/production'
import { FLOOR_READ_ROLES } from './rawMaterials'

// Plan-driven milling (Task 6): siever records a production run — grain in, flour + choker out —
// directly against the variety pool (no ProductionJob). Thin route: validate shape, role-gate, pull
// orgId/uid from res.locals (never req.body), delegate to services/production.ts for everything else.

const router = Router()
const QUALITIES = ['normal', 'coarse', 'fine']

// Known service-thrown codes → HTTP status. Anything else is logged server-side and answered opaquely.
const ERROR_STATUS: Record<string, number> = {
  grain_lot_not_found: 400,
  grain_lot_not_open: 400,
  grain_lot_expired: 400,
  grain_lot_not_grain: 400,
  raw_material_not_found: 400,
  variety_mismatch: 400,
  invalid_grain_used: 400,
  grain_insufficient: 409,
}

function validateGrainCondition(raw: unknown): GrainConditionInput | undefined {
  if (raw == null || typeof raw !== 'object') return undefined
  const b = raw as Record<string, unknown>
  const out: GrainConditionInput = {}
  if (b.odourOk !== undefined) out.odourOk = Boolean(b.odourOk)
  if (b.visualOk !== undefined) out.visualOk = Boolean(b.visualOk)
  if (typeof b.note === 'string') out.note = b.note.trim()
  return out
}

function validate(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>
  const variety = typeof b.variety === 'string' ? b.variety.trim() : ''
  const grainLotId = typeof b.grainLotId === 'string' ? b.grainLotId.trim() : ''
  const grainUsedKg = Number(b.grainUsedKg)
  const flourKg = Number(b.flourKg)
  const chokerKg = b.chokerKg === undefined || b.chokerKg === '' ? 0 : Number(b.chokerKg)
  const drumCount = b.drumCount === undefined || b.drumCount === '' ? undefined : Number(b.drumCount)
  const quality = b.quality === undefined ? undefined : String(b.quality)
  const grainCondition = validateGrainCondition(b.grainCondition)

  if (!variety) return null
  if (!grainLotId || !mongoose.Types.ObjectId.isValid(grainLotId)) return null
  if (!Number.isFinite(grainUsedKg) || grainUsedKg <= 0) return null
  if (!Number.isFinite(flourKg) || flourKg <= 0) return null
  if (!Number.isFinite(chokerKg) || chokerKg < 0) return null
  if (drumCount !== undefined && (!Number.isFinite(drumCount) || drumCount < 0)) return null
  if (quality !== undefined && !QUALITIES.includes(quality)) return null

  return {
    variety, grainLotId, grainUsedKg, flourKg, chokerKg, drumCount,
    quality: quality as 'normal' | 'coarse' | 'fine' | undefined,
    grainCondition,
  }
}

// Record a production run: creates a job-less flour SubLot + debits the grain lot.
router.post('/runs', requireAuth, async (req, res) => {
  if (!hasRole(res, 'siever')) return res.status(403).json({ error: 'forbidden' })
  // plannedForDay is checked separately (own opaque code) because an empty value doesn't fail loudly
  // downstream — the plan board's progress query filters SubLot by exact plannedForDay, so a lot saved
  // with '' silently never counts toward any day's target instead of erroring.
  const rawPlannedForDay = (req.body as Record<string, unknown> | undefined)?.plannedForDay
  const plannedForDay = typeof rawPlannedForDay === 'string' ? rawPlannedForDay.trim() : ''
  if (!plannedForDay) return res.status(400).json({ error: 'bad_planned_day' })
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const subLot = await recordProductionRun(res.locals.orgId, res.locals.uid, { ...fields, plannedForDay })
    res.json(subLot)
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    const status = ERROR_STATUS[code]
    if (!status) console.error('[production run]', err)
    res.status(status ?? 400).json({ error: status ? code : 'production_run_failed' })
  }
})

// FEFO-ordered open grain lots for a variety — feeds the siever's lot picker on the run form.
// Role-gated to the same floor-read roles routes/rawMaterials.ts's GET /lots uses (raw/grain-lot data
// is ₹-sensitive; the service layer strips cost/vendor fields outright for this picker-only caller).
router.get('/grain-lots', requireAuth, async (req, res) => {
  if (!FLOOR_READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const variety = typeof req.query.variety === 'string' ? req.query.variety.trim() : ''
  if (!variety) return res.status(400).json({ error: 'missing_variety' })
  try {
    const lots = await openGrainLotsForVariety(res.locals.orgId, variety)
    res.json(lots)
  } catch (err) {
    console.error('[production grain-lots]', err)
    res.status(400).json({ error: 'grain_lots_read_failed' })
  }
})

export default router
