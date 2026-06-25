import { Router } from 'express'
import mongoose from 'mongoose'
import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'
import ProductionJob from '../models/ProductionJob'
import StockAdjustment from '../models/StockAdjustment'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'
import { PSD_KEYS } from '../constants/psd'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'quality_manager']   // PSD spec + lot size (quality-owned specs)
const KG_DRUM_ROLES = ['plant_manager', 'ops_manager']       // kg/drum + needsReview clear (ops-owned, matches SKU-confirm roles)

// List all product configs for the org (bare array — callers include CreateJobPage; shape must not change).
// Excludes active:false by default; pass ?includeInactive=1 to return all (e.g. the config admin page).
router.get('/', requireAuth, async (req, res) => {
  const query: Record<string, unknown> = { orgId: res.locals.orgId }
  if (!req.query.includeInactive) query.active = { $ne: false }
  const configs = await ProductConfig.find(query).sort({ productKey: 1 })
  res.json(configs)
})

// ⚠️ Literal single-segment routes like GET /unmatched MUST be declared BEFORE '/:productKey' to
// avoid being matched as productKey="unmatched". Same pattern as the shadowing bug in millRuns.ts.

// Compute unmatchedVarieties: productKeys with no grainRecipe, no rawMaterialId, and no RawMaterial
// whose varietyKey === productKey. Separate endpoint to avoid breaking bare-array list callers.
router.get('/unmatched', requireAuth, async (_req, res) => {
  const configs = await ProductConfig.find({ orgId: res.locals.orgId }).sort({ productKey: 1 })
  const materials = await RawMaterial.find({ orgId: res.locals.orgId, active: true }).select('varietyKey').lean()
  const varietyKeys = new Set(materials.map(m => m.varietyKey))
  const unmatchedVarieties = configs
    .filter(c => !c.grainRecipe?.length && !c.rawMaterialId && !varietyKeys.has(c.productKey))
    .map(c => c.productKey)
  res.json({ unmatchedVarieties })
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
  // Optional extraction/yield fraction (0–1); only applied when supplied.
  let yieldPct: number | undefined
  if (req.body?.yieldPct !== undefined && req.body?.yieldPct !== '') {
    yieldPct = Number(req.body.yieldPct)
    if (!Number.isFinite(yieldPct) || yieldPct <= 0 || yieldPct > 1) return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { kgPerDrum, needsReview: false, updatedBy: res.locals.uid, ...(minStockKg !== undefined ? { minStockKg } : {}), ...(yieldPct !== undefined ? { yieldPct } : {}) } },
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

// Save raw-material mapping for a product (plant/ops manager only).
// Body is exactly one of: { rawMaterialId } (1:1), { grainRecipe: [{rawMaterialId, fraction}] } (blend),
// or {} / { clear: true } to unset both. Setting one clears the other.
router.post('/:productKey/raw-mapping', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const body = req.body ?? {}

  try {
    let update: Record<string, unknown>

    if (body.grainRecipe !== undefined) {
      // Blend mode: validate each entry then check sum
      const raw: unknown = body.grainRecipe
      if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: 'invalid_value' })
      const recipe: { rawMaterialId: mongoose.Types.ObjectId; fraction: number }[] = []
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') return res.status(400).json({ error: 'invalid_value' })
        const fraction = Number(entry.fraction)
        if (!Number.isFinite(fraction) || fraction <= 0) return res.status(400).json({ error: 'invalid_value' })
        if (!mongoose.Types.ObjectId.isValid(entry.rawMaterialId)) return res.status(400).json({ error: 'invalid_value' })
        recipe.push({ rawMaterialId: new mongoose.Types.ObjectId(String(entry.rawMaterialId)), fraction })
      }
      const sum = recipe.reduce((acc, r) => acc + r.fraction, 0)
      if (Math.abs(sum - 1) > 0.01) return res.status(400).json({ error: 'invalid_value' })
      update = { $set: { grainRecipe: recipe, updatedBy: res.locals.uid }, $unset: { rawMaterialId: '' } }
    } else if (body.rawMaterialId !== undefined) {
      // 1:1 direct mode
      if (!mongoose.Types.ObjectId.isValid(body.rawMaterialId)) return res.status(400).json({ error: 'invalid_value' })
      const rawMaterialId = new mongoose.Types.ObjectId(String(body.rawMaterialId))
      update = { $set: { rawMaterialId, updatedBy: res.locals.uid }, $unset: { grainRecipe: '' } }
    } else {
      // Clear both (empty body or { clear: true })
      update = { $set: { updatedBy: res.locals.uid }, $unset: { rawMaterialId: '', grainRecipe: '' } }
    }

    // Pre-fetch to capture oldValue for audit and to guard against ghost-config writes (Fix 1 + Fix 2)
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    if (!existing) return res.status(404).json({ error: 'not_found' })

    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      update,
      { new: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'raw_mapping',
      oldValue: existing.rawMaterialId !== undefined
        ? { rawMaterialId: existing.rawMaterialId }
        : (existing.grainRecipe?.length ? { grainRecipe: existing.grainRecipe } : null),
      newValue: body.grainRecipe !== undefined ? 'blend' : (body.rawMaterialId !== undefined ? String(body.rawMaterialId) : null),
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config raw-mapping]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

// Save the assembly-blend recipe for a product (plant/ops manager only): sets productType='blend' and
// the component list. fraction = share of output kg (Σ ≈ 1.0). intermediate.ref = a known productKey;
// additive.ref = a known RawMaterial _id.
router.post('/:productKey/blend-recipe', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const raw: unknown = req.body?.blendRecipe
  if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: 'invalid_value' })

  const recipe: { kind: 'intermediate' | 'additive'; ref: string; fraction: number }[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return res.status(400).json({ error: 'invalid_value' })
    const kind = (entry as any).kind
    const fraction = Number((entry as any).fraction)
    const ref = String((entry as any).ref ?? '')
    if (kind !== 'intermediate' && kind !== 'additive') return res.status(400).json({ error: 'invalid_value' })
    if (!Number.isFinite(fraction) || fraction <= 0) return res.status(400).json({ error: 'invalid_value' })
    if (!ref) return res.status(400).json({ error: 'invalid_value' })
    recipe.push({ kind, ref, fraction })
  }
  const sum = recipe.reduce((acc, r) => acc + r.fraction, 0)
  if (Math.abs(sum - 1) > 0.01) return res.status(400).json({ error: 'invalid_value' })

  // Validate refs: intermediate → existing productKey; additive → existing RawMaterial _id.
  for (const c of recipe) {
    if (c.kind === 'intermediate') {
      const exists = await ProductConfig.exists({ orgId: res.locals.orgId, productKey: c.ref })
      if (!exists) return res.status(400).json({ error: 'invalid_value', field: c.ref })
    } else {
      if (!mongoose.Types.ObjectId.isValid(c.ref)) return res.status(400).json({ error: 'invalid_value', field: c.ref })
      const exists = await RawMaterial.exists({ orgId: res.locals.orgId, _id: c.ref })
      if (!exists) return res.status(400).json({ error: 'invalid_value', field: c.ref })
    }
  }

  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    if (!existing) return res.status(404).json({ error: 'not_found' })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { productType: 'blend', blendRecipe: recipe, updatedBy: res.locals.uid } },
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'blend_recipe', oldValue: existing.get('blendRecipe') ?? null, newValue: recipe,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config blend-recipe]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

// Guarded delete for a product variety. Hard-deletes only when fully unreferenced (no jobs, no stock
// adjustments, and not used as a blend component). Otherwise soft-deactivates (active:false) so it is
// hidden from active lists + new job creation while preserving history.
router.delete('/:productKey', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const productKey = req.params.productKey as string
    const orgId = res.locals.orgId as string
    const cfg = await ProductConfig.findOne({ orgId, productKey })
    if (!cfg) return res.status(404).json({ error: 'not_found' })

    const [jobs, adjustments, blendUses] = await Promise.all([
      ProductionJob.countDocuments({ orgId, grainVariety: productKey }),
      StockAdjustment.countDocuments({ orgId, grainVariety: productKey }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ProductConfig.countDocuments({ orgId, blendRecipe: { $elemMatch: { kind: 'intermediate', ref: productKey } } } as any),
    ])

    if (jobs + adjustments + blendUses === 0) {
      await ProductConfig.deleteOne({ orgId, productKey })
      await ConfigAuditLog.create({
        orgId, scope: 'product_config', key: productKey,
        param: 'delete', oldValue: null, newValue: 'hard_deleted',
        changedBy: (res.locals.displayName || res.locals.uid) as string,
      })
      return res.json({ ok: true, deleted: true })
    }

    cfg.set('active', false)
    await cfg.save()
    await ConfigAuditLog.create({
      orgId, scope: 'product_config', key: productKey,
      param: 'delete', oldValue: null, newValue: 'deactivated',
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true, deleted: false, deactivated: true, refs: { jobs, adjustments, blendUses } })
  } catch (err) {
    console.error('[product-config delete]', err)
    res.status(400).json({ error: 'config_delete_failed' })
  }
})

// Reactivate a previously deactivated variety (sets active:true).
router.post('/:productKey/reactivate', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const productKey = req.params.productKey as string
    const orgId = res.locals.orgId as string
    const cfg = await ProductConfig.findOne({ orgId, productKey })
    if (!cfg) return res.status(404).json({ error: 'not_found' })
    cfg.set('active', true)
    await cfg.save()
    await ConfigAuditLog.create({
      orgId, scope: 'product_config', key: productKey,
      param: 'reactivate', oldValue: false, newValue: true,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config reactivate]', err)
    res.status(400).json({ error: 'config_reactivate_failed' })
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

// WS-6 21b: toggle whether this product is machine-filled (vs manual). Drives the fill task's
// fillMethod at job creation, which routes machine-fill / manual-fill packers via skill affinity.
router.post('/:productKey/machine-filled', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  if (typeof req.body?.machineFilled !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  const machineFilled = req.body.machineFilled as boolean
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { machineFilled, updatedBy: res.locals.uid }, $setOnInsert: { kgPerDrum: existing?.kgPerDrum ?? 0 } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'machineFilled', oldValue: existing?.get('machineFilled') ?? false, newValue: machineFilled,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config machine-filled update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

export default router
