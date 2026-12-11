import { Router } from 'express'
import mongoose from 'mongoose'
import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductionJob from '../models/ProductionJob'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'
import { PSD_KEYS } from '../constants/psd'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'quality_manager']   // PSD spec + lot size (quality-owned specs)
const KG_DRUM_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager', 'quality_manager']       // kg/drum, raw/blend mapping (ops + inventory own recipes that drive deductions)

// List all product configs for the org (bare array — callers include CreateJobPage; shape must not change)
router.get('/', requireAuth, async (_req, res) => {
  const configs = await ProductConfig.find({ orgId: res.locals.orgId }).sort({ productKey: 1 })
  res.json(configs)
})

// ⚠️ Literal single-segment routes like GET /unmatched MUST be declared BEFORE '/:productKey' to
// avoid being matched as productKey="unmatched". Same pattern as the shadowing bug in millRuns.ts.

// Compute unmatchedVarieties: productKeys with no milledRecipe, no rawMaterialId, and no RawMaterial
// whose varietyKey === productKey. Separate endpoint to avoid breaking bare-array list callers.
router.get('/unmatched', requireAuth, async (_req, res) => {
  const configs = await ProductConfig.find({ orgId: res.locals.orgId }).sort({ productKey: 1 })
  const materials = await RawMaterial.find({ orgId: res.locals.orgId, active: true }).select('varietyKey').lean()
  const varietyKeys = new Set(materials.map(m => m.varietyKey))
  const unmatchedVarieties = configs
    .filter(c => !c.milledRecipe?.length && !c.rawMaterialId && !varietyKeys.has(c.productKey))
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

// Save product config (plant/ops manager) + audit; also clears needsReview on auto-created stubs.
// kgPerDrum is DEPRECATED (drums→kg) — still accepted for back-compat but no longer required.
router.post('/:productKey', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  let kgPerDrum: number | undefined
  if (req.body?.kgPerDrum !== undefined && req.body?.kgPerDrum !== '') {
    kgPerDrum = Number(req.body.kgPerDrum)
    if (!Number.isFinite(kgPerDrum) || kgPerDrum <= 0) return res.status(400).json({ error: 'invalid_value' })
  }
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
  // Optional intermediate-flour shelf life (days); only applied when supplied.
  let shelfLifeDays: number | undefined
  if (req.body?.shelfLifeDays !== undefined && req.body?.shelfLifeDays !== '') {
    shelfLifeDays = Number(req.body.shelfLifeDays)
    if (!Number.isFinite(shelfLifeDays) || shelfLifeDays <= 0) return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { needsReview: false, updatedBy: res.locals.uid, ...(kgPerDrum !== undefined ? { kgPerDrum } : {}), ...(minStockKg !== undefined ? { minStockKg } : {}), ...(yieldPct !== undefined ? { yieldPct } : {}), ...(shelfLifeDays !== undefined ? { shelfLifeDays } : {}) } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'config', oldValue: null,
      newValue: { ...(kgPerDrum !== undefined ? { kgPerDrum } : {}), ...(minStockKg !== undefined ? { minStockKg } : {}), ...(yieldPct !== undefined ? { yieldPct } : {}), ...(shelfLifeDays !== undefined ? { shelfLifeDays } : {}) },
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

// Save raw-material mapping for a product (plant/ops manager only).
// Body is exactly one of: { rawMaterialId } (1:1), { milledRecipe: [{rawMaterialId, fraction}] } (blend),
// or {} / { clear: true } to unset both. Setting one clears the other.
router.post('/:productKey/raw-mapping', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const body = req.body ?? {}

  try {
    let update: Record<string, unknown>

    if (body.milledRecipe !== undefined) {
      // Blend mode: validate each entry then check sum
      const raw: unknown = body.milledRecipe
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
      // A milled mapping (multi-grain grist) is the MILLED side — cross-clear the blend side to hold the
      // {rawMaterialId ⊕ milledRecipe ⊕ blendRecipe} invariant, and pin productType to 'milled'.
      update = { $set: { milledRecipe: recipe, productType: 'milled', updatedBy: res.locals.uid }, $unset: { rawMaterialId: '', blendRecipe: '' } }
    } else if (body.rawMaterialId !== undefined) {
      // 1:1 direct mode — the MILLED/repack side; cross-clear the milled-multigrain + blend sides.
      if (!mongoose.Types.ObjectId.isValid(body.rawMaterialId)) return res.status(400).json({ error: 'invalid_value' })
      const rawMaterialId = new mongoose.Types.ObjectId(String(body.rawMaterialId))
      update = { $set: { rawMaterialId, productType: 'milled', updatedBy: res.locals.uid }, $unset: { milledRecipe: '', blendRecipe: '' } }
    } else {
      // Clear the milled mapping (empty body or { clear: true }) — leaves the product a stub.
      update = { $set: { updatedBy: res.locals.uid }, $unset: { rawMaterialId: '', milledRecipe: '' } }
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
        : (existing.milledRecipe?.length ? { milledRecipe: existing.milledRecipe } : null),
      newValue: body.milledRecipe !== undefined ? 'blend' : (body.rawMaterialId !== undefined ? String(body.rawMaterialId) : null),
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config raw-mapping]', err)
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
      { $set: { psdSpec, updatedBy: res.locals.uid } },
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
      { $set: { machineFilled, updatedBy: res.locals.uid } },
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

// Delete a product config. Blocks with 409 in_use if a SKU mapping or any job still references this
// productKey (grainVariety), unless ?force=true — there's no soft-delete field, so this is a real
// removal and the caller must acknowledge the references.
router.delete('/:productKey', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const productKey = req.params.productKey as string
    const cfg = await ProductConfig.findOne({ orgId, productKey })
    if (!cfg) return res.status(404).json({ error: 'not_found' })
    const force = req.body?.force === true || req.query.force === 'true'
    const [skus, jobs] = await Promise.all([
      ClientSkuMapping.countDocuments({ orgId, grainVariety: productKey }),
      ProductionJob.countDocuments({ orgId, grainVariety: productKey }),
    ])
    if (skus + jobs > 0 && !force) return res.status(409).json({ error: 'in_use', refs: { skus, jobs } })
    await ProductConfig.deleteOne({ orgId, productKey })
    await ConfigAuditLog.create({
      orgId, scope: 'product_config', key: productKey, param: 'deleted',
      oldValue: cfg.get('kgPerDrum') ?? null, newValue: null,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true, deleted: true })
  } catch (err) {
    console.error('[product-config delete]', err)
    res.status(400).json({ error: 'config_delete_failed' })
  }
})

router.post('/:productKey/blend-recipe', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const raw: unknown = req.body?.blendRecipe
  if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: 'invalid_value' })

  const recipe: { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number; process?: true }[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return res.status(400).json({ error: 'invalid_value' })
    const kind = (entry as any).kind
    const fraction = Number((entry as any).fraction)
    const ref = String((entry as any).ref ?? '')
    if (kind !== 'intermediate' && kind !== 'grain' && kind !== 'repack' && kind !== 'additive') return res.status(400).json({ error: 'invalid_value' })
    if (!Number.isFinite(fraction) || fraction <= 0) return res.status(400).json({ error: 'invalid_value' })
    if (!ref) return res.status(400).json({ error: 'invalid_value' })
    // A process line (frying fat) is a material used up in making, on top of the recipe — see the model.
    const process = (entry as any).process === true
    if (process && kind !== 'repack' && kind !== 'additive') return res.status(400).json({ error: 'invalid_value' })
    recipe.push(process ? { kind, ref, fraction, process: true } : { kind, ref, fraction })
  }
  // The recipe proper (non-process lines) must still add up to 1 — process lines are extra.
  const sum = recipe.filter(r => !r.process).reduce((acc, r) => acc + r.fraction, 0)
  if (Math.abs(sum - 1) > 0.01) return res.status(400).json({ error: 'invalid_value' })

  // Validate refs: grain → a milled (non-blend) ProductConfig's productKey, never this product itself — it
  // is milled to order (provisionMilling spawns grainVariety=ref) and drawn from the flour pool keyed by
  // productKey, so a raw-grain varietyKey would not resolve (sattu is milled from 'roasted-chana');
  // intermediate → existing productKey (draw its flour pool); additive → existing RawMaterial _id.
  for (const c of recipe) {
    if (c.kind === 'grain') {
      const exists = c.ref !== req.params.productKey
        && await ProductConfig.exists({ orgId: res.locals.orgId, productKey: c.ref, productType: { $ne: 'blend' } })
      if (!exists) return res.status(400).json({ error: 'invalid_value', field: c.ref })
    } else if (c.kind === 'intermediate') {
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
    // Setting a blendRecipe makes this the ASSEMBLED side — cross-clear the milled mapping
    // (rawMaterialId / milledRecipe) to hold the {rawMaterialId ⊕ milledRecipe ⊕ blendRecipe} invariant.
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { productType: 'blend', blendRecipe: recipe, updatedBy: res.locals.uid }, $unset: { rawMaterialId: '', milledRecipe: '' } },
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

export default router
