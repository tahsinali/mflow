import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { qcNotTestedDigest, qcNotTestedDigestAllOrgs } from '../services/qcDigest'
import QualitySpec from '../models/QualitySpec'
import QualityParameterWording from '../models/QualityParameterWording'
import { QUALITY_PARAMETERS, PARAMETERS_BY_KEY, isQualityStage } from '../constants/qualityParameters'
import { qualityDashboard } from '../services/qualityDashboard'

const router = Router()

// End-of-day QC integrity digest — raises one consolidated "X of Y testing tasks were not performed"
// alarm for the day. Two callers (mirrors /watchtower/sweep):
//   1. Cron: Cloud Scheduler sends `x-cron-secret: <CRON_SECRET>` → run for all orgs (schedule this
//      once daily at end of day IST).
//   2. Manager (no cron secret): a valid Firebase token + manager role → run for their org (manual).
router.post('/qc-digest', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await qcNotTestedDigestAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager') && !hasRole(res, 'quality_manager')) {
      res.status(403).json({ error: 'forbidden' })
      return
    }
    res.json(await qcNotTestedDigest(res.locals.orgId))
  })
})

// ── Quality specs — the acceptance limits Vedika fills ────────────────────────────────────────────
// Read is open to anyone who performs or oversees a check (the QC forms need the limits to render
// conformance inline). Write is QM + plant_manager: these numbers end up on a customer certificate.
const SPEC_READ_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor', 'siever', 'miller', 'packer']
const SPEC_WRITE_ROLES = ['plant_manager', 'quality_manager']
const canRead = (res: any) => SPEC_READ_ROLES.some(r => hasRole(res, r))
const canWrite = (res: any) => SPEC_WRITE_ROLES.some(r => hasRole(res, r))

/** Everything the Quality dashboard shows, in one fetch so the panels can't disagree. */
router.get('/dashboard', requireAuth, async (req, res) => {
  if (!canRead(res)) return res.status(403).json({ error: 'forbidden' })
  const days = Math.min(180, Math.max(1, Number(req.query.days) || 30))
  res.json(await qualityDashboard(res.locals.orgId, days))
})

/** The parameter vocabulary + the org's customer-facing wording overrides. */
router.get('/parameters', requireAuth, async (_req, res) => {
  if (!canRead(res)) return res.status(403).json({ error: 'forbidden' })
  const overrides = await QualityParameterWording.find({ orgId: res.locals.orgId }).lean()
  const byKey = new Map((overrides as any[]).map(o => [o.parameter, o]))
  res.json({
    parameters: QUALITY_PARAMETERS.map(p => {
      const o = byKey.get(p.key)
      return {
        ...p,
        publicLabel: o?.publicLabel || p.publicLabel,
        plainMeaning: o?.plainMeaning || p.plainMeaning,
        wordingEdited: !!o,
      }
    }),
  })
})

/** Specs for one stage + subject. Used by the editor AND by the QC forms to render limits inline. */
router.get('/specs', requireAuth, async (req, res) => {
  if (!canRead(res)) return res.status(403).json({ error: 'forbidden' })
  const stage = String(req.query.stage ?? '')
  const subjectRef = String(req.query.subjectRef ?? '')
  if (!isQualityStage(stage) || !subjectRef) return res.status(400).json({ error: 'invalid_value' })
  const rows = await QualitySpec.find({ orgId: res.locals.orgId, stage, subjectRef, active: true }).lean()
  res.json({ stage, subjectRef, specs: rows })
})

/**
 * Upsert one limit. Saving is what marks a row REVIEWED — an unreviewed copied default is never
 * applied by the evaluator, so this is the moment a number starts affecting inspections.
 */
router.post('/specs', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const { stage, subjectType, subjectRef, parameter } = req.body ?? {}
  if (!isQualityStage(stage)) return res.status(400).json({ error: 'invalid_stage' })
  if (subjectType !== 'raw_material' && subjectType !== 'product') return res.status(400).json({ error: 'invalid_subject_type' })
  if (!subjectRef || !PARAMETERS_BY_KEY[parameter]) return res.status(400).json({ error: 'invalid_parameter' })
  if (!PARAMETERS_BY_KEY[parameter].stages.includes(stage)) return res.status(400).json({ error: 'parameter_not_in_stage' })

  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))
  const min = num(req.body.min), max = num(req.body.max)
  if ((min !== null && !Number.isFinite(min)) || (max !== null && !Number.isFinite(max))) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  // A row with neither bound is not a spec — it would silently read as "no spec" forever.
  if (min === null && max === null) return res.status(400).json({ error: 'min_or_max_required' })
  if (min !== null && max !== null && min > max) return res.status(400).json({ error: 'min_above_max' })

  const row = await QualitySpec.findOneAndUpdate(
    { orgId: res.locals.orgId, stage, subjectRef, parameter },
    {
      $set: {
        subjectType, min: min ?? undefined, max: max ?? undefined, active: true,
        needsReview: false,                                  // saving IS the review
        updatedBy: res.locals.uid, updatedByName: res.locals.displayName || '',
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  )
  res.json({ ok: true, spec: row })
})

/**
 * Seed a subject's limits by copying an already-reviewed one of the SAME subjectType. MFlow ships no
 * default numbers — every default traces back to a value a human typed. Copied rows land
 * `needsReview: true` and are not applied until saved individually; existing rows are never
 * overwritten, so this can be re-run safely.
 */
router.post('/specs/copy', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const { stage, subjectType, subjectRef, fromSubjectRef, fromLabel } = req.body ?? {}
  if (!isQualityStage(stage)) return res.status(400).json({ error: 'invalid_stage' })
  if (!subjectRef || !fromSubjectRef) return res.status(400).json({ error: 'invalid_value' })
  if (subjectRef === fromSubjectRef) return res.status(400).json({ error: 'same_subject' })

  const source = await QualitySpec.find({
    orgId: res.locals.orgId, stage, subjectRef: fromSubjectRef, active: true, needsReview: false,
  }).lean()
  if (!source.length) return res.status(404).json({ error: 'no_reviewed_source' })

  const existing = await QualitySpec.find({ orgId: res.locals.orgId, stage, subjectRef }).select('parameter').lean()
  const have = new Set((existing as any[]).map(r => r.parameter))

  const created = []
  for (const s of source as any[]) {
    if (have.has(s.parameter)) continue                     // never clobber a limit already set
    created.push(await QualitySpec.create({
      orgId: res.locals.orgId, stage, subjectType, subjectRef, parameter: s.parameter,
      min: s.min, max: s.max, active: true,
      needsReview: true,
      copiedFrom: fromSubjectRef, copiedFromLabel: String(fromLabel ?? fromSubjectRef).slice(0, 120),
      updatedBy: res.locals.uid, updatedByName: res.locals.displayName || '',
    }))
  }
  res.json({ ok: true, copied: created.length, skipped: source.length - created.length })
})

/** Edit the customer-facing wording for a parameter. Drafted in code, owned by the QM. */
router.post('/parameters/:key/wording', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const key = String(req.params.key)
  if (!PARAMETERS_BY_KEY[key]) return res.status(400).json({ error: 'invalid_parameter' })
  const publicLabel = String(req.body?.publicLabel ?? '').trim().slice(0, 120)
  const plainMeaning = String(req.body?.plainMeaning ?? '').trim().slice(0, 600)
  if (!publicLabel || !plainMeaning) return res.status(400).json({ error: 'wording_required' })
  const row = await QualityParameterWording.findOneAndUpdate(
    { orgId: res.locals.orgId, parameter: key },
    { $set: { publicLabel, plainMeaning, updatedBy: res.locals.uid, updatedByName: res.locals.displayName || '' } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  )
  res.json({ ok: true, wording: row })
})

export default router
