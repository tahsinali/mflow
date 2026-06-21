import { Router } from 'express'
import ProductConfig from '../models/ProductConfig'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'
import { PSD_KEYS } from '../constants/psd'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'quality_manager']   // PSD spec + lot size (quality-owned specs)
const KG_DRUM_ROLES = ['plant_manager', 'ops_manager']       // kg/drum + needsReview clear (ops-owned, matches SKU-confirm roles)

// List all product configs for the org
router.get('/', requireAuth, async (_req, res) => {
  const configs = await ProductConfig.find({ orgId: res.locals.orgId }).sort({ productKey: 1 })
  res.json(configs)
})

// ⚠️ '/:productKey' (here + the POST below) captures ANY single-segment GET/POST (/<x>). Declare any
// literal single-segment route (e.g. GET /summary) ABOVE these, or it'll be read as productKey="summary".
// See the mill-check-interval shadowing bug (millRuns.ts /config) for what this breaks.
// Get one product's config (used by Label Drums); 404 if unset
router.get('/:productKey', requireAuth, async (req, res) => {
  const cfg = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
  if (!cfg) return res.status(404).json({ error: 'not_configured' })
  res.json(cfg)
})

// Upsert kgPerDrum (plant/ops manager) + audit; also clears needsReview on auto-created stubs
router.post('/:productKey', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const kgPerDrum = Number(req.body?.kgPerDrum)
  if (!Number.isFinite(kgPerDrum) || kgPerDrum <= 0) return res.status(400).json({ error: 'invalid_value' })
  // Optional safety-stock floor; only applied when supplied.
  let minStockKg: number | undefined
  if (req.body?.minStockKg !== undefined && req.body?.minStockKg !== '') {
    minStockKg = Number(req.body.minStockKg)
    if (!Number.isFinite(minStockKg) || minStockKg < 0) return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { kgPerDrum, needsReview: false, updatedBy: res.locals.uid, ...(minStockKg !== undefined ? { minStockKg } : {}) } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'kgPerDrum', oldValue: existing?.kgPerDrum ?? null, newValue: kgPerDrum,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

// Audit history for a product
router.get('/:productKey/audit', requireAuth, async (req, res) => {
  const log = await ConfigAuditLog.find({
    orgId: res.locals.orgId, scope: 'product_config', key: req.params.productKey,
  }).sort({ createdAt: -1 }).limit(50)
  res.json(log)
})

// Upsert psdSpec (manager only) + audit
router.post('/:productKey/psd-spec', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const input = req.body?.psdSpec
  if (!input || typeof input !== 'object') return res.status(400).json({ error: 'invalid_value' })
  const psdSpec: Record<string, { min: number; max: number }> = {}
  for (const key of PSD_KEYS) {
    const min = Number(input[key]?.min)
    const max = Number(input[key]?.max)
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
      return res.status(400).json({ error: 'invalid_value', field: key })
    }
    psdSpec[key] = { min, max }
  }
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { psdSpec, updatedBy: res.locals.uid }, $setOnInsert: { kgPerDrum: existing?.kgPerDrum ?? 0 } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'psdSpec', oldValue: existing?.get('psdSpec') ?? null, newValue: psdSpec,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config psd update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

// Upsert lotSizeDrums (manager only) + audit
router.post('/:productKey/lot-size', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const lotSizeDrums = Number(req.body?.lotSizeDrums)
  if (!Number.isFinite(lotSizeDrums) || lotSizeDrums <= 0) return res.status(400).json({ error: 'invalid_value' })
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { lotSizeDrums, updatedBy: res.locals.uid }, $setOnInsert: { kgPerDrum: existing?.kgPerDrum ?? 0 } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'lotSizeDrums', oldValue: existing?.get('lotSizeDrums') ?? null, newValue: lotSizeDrums,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config lot-size update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

export default router
