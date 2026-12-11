import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasRole } from '../middleware/auth'
import {
  recordProductionRun, openGrainLotsForVariety, correctProductionRun, listProductionRuns,
  releaseFlourGroup, holdFlourGroup, flourQcQueueGroups, setGroupPsd,
  releaseHeldWithCorrection, discardHeldAsWaste, heldFlourGroups,
  CorrectionCollisionError, GrainInsufficientError, type GrainConditionInput, type PsdWriteInput,
} from '../services/production'
import { emitFlag } from '../services/flags'
import { FLOOR_READ_ROLES } from './rawMaterials'
import { PSD_KEYS } from '../constants/psd'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const QC_ROLE = 'quality_manager'
// The Flour QC Queue page (queue read + release/hold/PSD) is open to any manager on shift, not just
// the quality_manager — a food-safety call that can't wait on one specific role being logged in. Held-
// flour disposition (a separate page) stays quality_manager-only — see the /held/* routes below, which
// still gate on QC_ROLE alone.
const QC_QUEUE_ROLES = ['quality_manager', 'plant_manager', 'ops_manager', 'supervisor']
const canActQcQueue = (res: import('express').Response) => QC_QUEUE_ROLES.some(r => hasRole(res, r))

// Plan-driven milling (Task 6): siever records a production run — grain in, flour + choker out —
// directly against the variety pool (no ProductionJob). Thin route: validate shape, role-gate, pull
// orgId/uid from res.locals (never req.body), delegate to services/production.ts for everything else.

const router = Router()
const QUALITIES = ['normal', 'coarse', 'fine']
// Who may record/correct a production run: the floor role (siever) plus managers
// who oversee and may record on the floor's behalf.
const RECORD_ROLES = ['miller', 'siever', 'plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const canRecord = (res: import('express').Response) => RECORD_ROLES.some(r => hasRole(res, r))

// Known service-thrown codes → HTTP status. Anything else is logged server-side and answered opaquely.
const ERROR_STATUS: Record<string, number> = {
  grain_lot_not_found: 400,
  grain_lot_not_open: 400,
  grain_lot_expired: 400,
  grain_lot_not_grain: 400,
  raw_material_not_found: 400,
  variety_mismatch: 400,
  variety_not_single_grain: 400,
  invalid_grain_used: 400,
  grain_insufficient: 409,
  not_found: 404,
  already_corrected: 409,
  invalid_flour_kg: 400,
  invalid_choker_kg: 400,
  not_a_production_run: 400,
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

function validateExtraGrainLots(raw: unknown): { grainLotId: string; kg: number }[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: { grainLotId: string; kg: number }[] = []
  for (const r of raw) {
    const o = (r ?? {}) as Record<string, unknown>
    const grainLotId = typeof o.grainLotId === 'string' ? o.grainLotId.trim() : ''
    const kg = Number(o.kg)
    if (!grainLotId || !mongoose.Types.ObjectId.isValid(grainLotId)) continue
    if (!Number.isFinite(kg) || kg <= 0) continue
    out.push({ grainLotId, kg })
  }
  return out.length ? out : undefined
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
  const extraGrainLots = validateExtraGrainLots(b.extraGrainLots)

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
    grainCondition, extraGrainLots,
  }
}

// Record a production run: creates a job-less flour SubLot + debits the grain lot.
router.post('/runs', requireAuth, async (req, res) => {
  if (!canRecord(res)) return res.status(403).json({ error: 'forbidden' })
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
    if (err instanceof GrainInsufficientError) {
      return res.status(409).json({
        error: 'grain_insufficient', remainingKg: err.remainingKg, neededKg: err.neededKg, coveredKg: err.coveredKg,
      })
    }
    const code = err instanceof Error ? err.message : ''
    const status = ERROR_STATUS[code]
    if (!status) console.error('[production run]', err)
    res.status(status ?? 400).json({ error: status ? code : 'production_run_failed' })
  }
})

// The miller/siever can't top up grain stock themselves — that's purchasing/inventory's call. This
// just raises a visible, role-targeted flag so the Supervisor knows a run is blocked on it, mirroring
// every other "notify" moment in the app (emitFlag → the Alarms page), rather than a bespoke channel.
router.post('/notify-shortage', requireAuth, async (req, res) => {
  if (!canRecord(res)) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const variety = typeof b.variety === 'string' ? b.variety.trim() : ''
  const neededKg = Number(b.neededKg)
  const shortfallKg = Number(b.shortfallKg)
  if (!variety || !Number.isFinite(neededKg) || neededKg <= 0) return res.status(400).json({ error: 'invalid_value' })
  try {
    await emitFlag({
      orgId: res.locals.orgId, type: 'grain_shortage_reported', source: 'production', severity: 'critical',
      audience: ['supervisor', 'inventory_manager', 'ops_manager', 'plant_manager'],
      message: `Out of ${variety} grain mid-run — needed ${neededKg} kg${Number.isFinite(shortfallKg) && shortfallKg > 0 ? `, short by ${shortfallKg} kg` : ''}. Waiting on a new delivery.`,
      payload: { variety, neededKg, shortfallKg: Number.isFinite(shortfallKg) ? shortfallKg : null },
      createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[production notify-shortage]', err)
    res.status(400).json({ error: 'notify_failed' })
  }
})

function validateCorrection(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>
  const grainUsedKg = Number(b.grainUsedKg)
  const flourKg = Number(b.flourKg)
  const chokerKg = b.chokerKg === undefined || b.chokerKg === '' ? 0 : Number(b.chokerKg)
  if (!Number.isFinite(grainUsedKg) || grainUsedKg <= 0) return null
  if (!Number.isFinite(flourKg) || flourKg <= 0) return null
  if (!Number.isFinite(chokerKg) || chokerKg < 0) return null
  return { grainUsedKg, flourKg, chokerKg }
}

// Correction path (spec §5.5): reverses a mis-entered run and posts a corrected SubLot in its place.
// Role-gated to RECORD_ROLES (same as the original entry — whoever may record a run may correct it).
// Collision (`correction_collision`) carries the drawnKg/requested detail the service
// computed so the UI can show the operator exactly why it was refused.
router.post('/runs/:id/correct', requireAuth, async (req, res) => {
  if (!canRecord(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const fields = validateCorrection(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const corrected = await correctProductionRun(res.locals.orgId, res.locals.uid, String(req.params.id), fields)
    res.json(corrected)
  } catch (err) {
    if (err instanceof CorrectionCollisionError) {
      return res.status(409).json({ error: 'correction_collision', drawnKg: err.drawnKg, requested: err.requested })
    }
    const code = err instanceof Error ? err.message : ''
    const status = ERROR_STATUS[code]
    if (!status) console.error('[production correct]', err)
    res.status(status ?? 400).json({ error: status ? code : 'production_correct_failed' })
  }
})

// Lists every job-less run logged for a day (reversed ones included) — feeds the correction UI. Same
// role gate as recording/correcting a run: whoever may log a run may look back and fix one, on anyone's
// behalf (not scoped to the logged-in user), matching correctProductionRun's own role-not-user gating.
router.get('/runs', requireAuth, async (req, res) => {
  if (!canRecord(res)) return res.status(403).json({ error: 'forbidden' })
  const day = typeof req.query.day === 'string' ? req.query.day.trim() : ''
  if (!DAY_RE.test(day)) return res.status(400).json({ error: 'bad_day' })
  try {
    const runs = await listProductionRuns(res.locals.orgId, day)
    res.json(runs)
  } catch (err) {
    console.error('[production runs list]', err)
    res.status(400).json({ error: 'runs_read_failed' })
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

function validateQcGroup(body: unknown): { variety: string; day: string } | null {
  const b = (body ?? {}) as Record<string, unknown>
  const variety = typeof b.variety === 'string' ? b.variety.trim() : ''
  const day = typeof b.day === 'string' ? b.day.trim() : ''
  if (!variety) return null
  if (!DAY_RE.test(day)) return null
  return { variety, day }
}

// Absent/null/'' means "no reading" and must stay unset (not coerce to a fake 0 — `Number(null)` is
// 0, which would silently persist as a real moisture reading). Anything else must parse to a finite
// number or the request is rejected outright.
function parseMoisturePct(raw: unknown): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return { ok: false }
  return { ok: true, value: n }
}

const PSD_RESULTS = ['pass', 'fail', 'not_tested']

// Shared PSD payload parser (Phase 3): `source` is either the whole request body (POST /qc/psd, where
// a reading is mandatory) or `body.psd` (POST /qc/release, where it's an optional add-on alongside
// moisturePct) — `source == null` means "no reading given", which is valid in the optional case and
// rejected by the caller in the mandatory case. `not_tested` skips fraction validation entirely; any
// other result requires every PSD_KEYS fraction to parse as a finite number, plus totalRecovery.
function validatePsdFields(source: unknown): { ok: true; value?: PsdWriteInput } | { ok: false } {
  if (source == null) return { ok: true, value: undefined }
  const b = source as Record<string, unknown>
  const psdResult = typeof b.psdResult === 'string' ? b.psdResult : ''
  if (!PSD_RESULTS.includes(psdResult)) return { ok: false }
  if (psdResult === 'not_tested') {
    const reason = typeof b.reason === 'string' ? b.reason.trim() : ''
    return { ok: true, value: { psdResult: 'not_tested', reason: reason || undefined } }
  }
  const fractionsRaw = (b.fractions ?? {}) as Record<string, unknown>
  const fractions: Record<string, number> = {}
  for (const k of PSD_KEYS) {
    const n = Number(fractionsRaw[k])
    if (!Number.isFinite(n)) return { ok: false }
    fractions[k] = n
  }
  const totalRecovery = Number(b.totalRecovery)
  if (!Number.isFinite(totalRecovery)) return { ok: false }
  return { ok: true, value: { psdResult: psdResult as 'pass' | 'fail', fractions, totalRecovery } }
}

// Pending QC queue: job-less production runs (siever POST /runs) sit `status:'pending'` until a QM
// releases or holds their whole {variety, plannedForDay} group. `day` narrows the queue to one day;
// omitted, every pending group across all days is returned.
router.get('/qc-queue', requireAuth, async (req, res) => {
  if (!canActQcQueue(res)) return res.status(403).json({ error: 'forbidden' })
  const day = typeof req.query.day === 'string' ? req.query.day.trim() : ''
  if (day && !DAY_RE.test(day)) return res.status(400).json({ error: 'bad_day' })
  try {
    const groups = await flourQcQueueGroups(res.locals.orgId, day || undefined)
    res.json(groups)
  } catch (err) {
    console.error('[production qc-queue]', err)
    res.status(400).json({ error: 'qc_queue_read_failed' })
  }
})

// Releases an entire day-variety group of job-less flour lots (Task 9): group-keyed QM QC flip,
// distinct from the legacy job-keyed flip in taskEngine.ts's qm_flour_moisture_test handler (left
// untouched for in-flight legacy jobs — see services/production.ts's releaseFlourGroup comment).
router.post('/qc/release', requireAuth, async (req, res) => {
  if (!canActQcQueue(res)) return res.status(403).json({ error: 'forbidden' })
  const fields = validateQcGroup(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const parsedMoisture = parseMoisturePct(b.moisturePct)
  if (!parsedMoisture.ok) return res.status(400).json({ error: 'invalid_value' })
  const parsedPsd = validatePsdFields(b.psd)
  if (!parsedPsd.ok) return res.status(400).json({ error: 'invalid_value' })
  try {
    const result = await releaseFlourGroup(res.locals.orgId, res.locals.uid, {
      ...fields, moisturePct: parsedMoisture.value, psd: parsedPsd.value,
    })
    res.json({ matched: result.matchedCount, released: result.modifiedCount })
  } catch (err) {
    console.error('[production qc release]', err)
    res.status(400).json({ error: 'qc_release_failed' })
  }
})

// Phase 3: "any time until best-before" PSD entry, independent of release/hold state — see
// services/production.ts's setGroupPsd for the pending-vs-released-vs-expired semantics.
router.post('/qc/psd', requireAuth, async (req, res) => {
  if (!canActQcQueue(res)) return res.status(403).json({ error: 'forbidden' })
  const fields = validateQcGroup(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  const parsedPsd = validatePsdFields(req.body)
  if (!parsedPsd.ok || !parsedPsd.value) return res.status(400).json({ error: 'invalid_value' })
  try {
    const result = await setGroupPsd(res.locals.orgId, res.locals.uid, { ...fields, psd: parsedPsd.value })
    res.json({ matched: result.matchedCount, updated: result.modifiedCount })
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    if (code === 'psd_after_expiry') return res.status(400).json({ error: 'psd_after_expiry' })
    if (code === 'not_found') return res.status(404).json({ error: 'not_found' })
    console.error('[production qc psd]', err)
    res.status(400).json({ error: 'qc_psd_failed' })
  }
})

// Holds an entire day-variety group of job-less flour lots back from the pool (Task 9 — see
// POST /qc/release above for the group-vs-legacy-job-flip distinction).
router.post('/qc/hold', requireAuth, async (req, res) => {
  if (!canActQcQueue(res)) return res.status(403).json({ error: 'forbidden' })
  const fields = validateQcGroup(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  const b = (req.body ?? {}) as Record<string, unknown>
  // A hold pulls flour out of the pool for a food-safety reason — require the QM to record why.
  const reason = typeof b.reason === 'string' ? b.reason.trim() : ''
  if (!reason) return res.status(400).json({ error: 'hold_reason_required' })
  try {
    const result = await holdFlourGroup(res.locals.orgId, res.locals.uid, { ...fields, reason })
    res.json({ matched: result.matchedCount, held: result.modifiedCount })
  } catch (err) {
    console.error('[production qc hold]', err)
    res.status(400).json({ error: 'qc_hold_failed' })
  }
})

// Task 10: held disposition. Every `qc/hold`ed day-variety group must eventually be dispositioned:
// released-with-correction (flour goes back into the drawable pool, disposition note appended alongside
// the original hold reason) or discarded-as-waste (flour is written off — `reversedAt` pulls it out of
// every pool computation; grain is NOT returned, since it was genuinely consumed). Both write routes
// require a non-empty `note` — same food-safety-decision-must-be-justified idiom as qc/hold's `reason`.

function validateDispositionNote(body: unknown): string | null {
  const b = (body ?? {}) as Record<string, unknown>
  const note = typeof b.note === 'string' ? b.note.trim() : ''
  return note || null
}

// Lists held (not-yet-dispositioned) day-variety groups for the QM's disposition queue. `day` narrows
// to one day; omitted, every held group across all days is returned.
router.get('/held', requireAuth, async (req, res) => {
  if (!hasRole(res, QC_ROLE)) return res.status(403).json({ error: 'forbidden' })
  const day = typeof req.query.day === 'string' ? req.query.day.trim() : ''
  if (day && !DAY_RE.test(day)) return res.status(400).json({ error: 'bad_day' })
  try {
    const groups = await heldFlourGroups(res.locals.orgId, day || undefined)
    res.json(groups)
  } catch (err) {
    console.error('[production held]', err)
    res.status(400).json({ error: 'held_read_failed' })
  }
})

router.post('/held/release', requireAuth, async (req, res) => {
  if (!hasRole(res, QC_ROLE)) return res.status(403).json({ error: 'forbidden' })
  const fields = validateQcGroup(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  const note = validateDispositionNote(req.body)
  if (!note) return res.status(400).json({ error: 'disposition_note_required' })
  try {
    const result = await releaseHeldWithCorrection(res.locals.orgId, res.locals.uid, { ...fields, note })
    res.json({ matched: result.matchedCount, released: result.modifiedCount })
  } catch (err) {
    console.error('[production held release]', err)
    res.status(400).json({ error: 'held_release_failed' })
  }
})

router.post('/held/discard', requireAuth, async (req, res) => {
  if (!hasRole(res, QC_ROLE)) return res.status(403).json({ error: 'forbidden' })
  const fields = validateQcGroup(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  const note = validateDispositionNote(req.body)
  if (!note) return res.status(400).json({ error: 'disposition_note_required' })
  try {
    const result = await discardHeldAsWaste(res.locals.orgId, res.locals.uid, { ...fields, note })
    res.json({ matched: result.matchedCount, discarded: result.modifiedCount })
  } catch (err) {
    console.error('[production held discard]', err)
    res.status(400).json({ error: 'held_discard_failed' })
  }
})

export default router
