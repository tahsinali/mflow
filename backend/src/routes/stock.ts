import { Router } from 'express'
import Organization from '../models/Organization'
import StockAdjustment from '../models/StockAdjustment'
import StockFlag from '../models/StockFlag'
import RawMaterial from '../models/RawMaterial'
import RawMaterialLedger from '../models/RawMaterialLedger'
import PackingMaterial from '../models/PackingMaterial'
import MaterialLedger from '../models/MaterialLedger'
import ProductConfig from '../models/ProductConfig'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeStock, projectShortfall } from '../services/stock'
import { nonMilledVarietySet } from '../services/milledVarieties'
import { computeOnHandByMaterial } from '../services/rawStock'
import { evaluateStatus, computeOnHand } from '../services/materials'
import { computeCoverage } from '../services/stockoutForecastDb'
import { ADJUST_REASON_SET } from '../config/adjustReasons'
import { planVarietyReconcile, commitVarietyReconcile } from '../services/reconcileStock'
import { reconcileAdapter } from '../services/reconcile'

const router = Router()
const STOCK_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']
// Floor roles that read on-hand / raise shortfall + declared-empty signals.
const FLOOR_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager', 'miller', 'siever', 'packer']

// Per-variety on-hand + shortfall projection.
router.get('/', requireAuth, async (_req, res) => {
  if (!STOCK_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const stock = await computeStock(res.locals.orgId)
    const projection = await projectShortfall(res.locals.orgId, stock, horizonDays)
    // Every variety a manager may adjust — not only those with stock history. Union of: varieties with
    // history (stock keys), all configured products, and every blend's grain/intermediate component.
    // Lets you seed/correct a variety (e.g. a blend input) that has never been produced yet.
    const cfgs = await ProductConfig.find({ orgId: res.locals.orgId }).select('productKey blendRecipe').lean()
    const known = new Set<string>(Object.keys(stock))
    for (const c of cfgs as { productKey?: string; blendRecipe?: { kind: string; ref: string }[] }[]) {
      if (c.productKey) known.add(c.productKey)
      for (const comp of c.blendRecipe ?? []) if ((comp.kind === 'grain' || comp.kind === 'intermediate') && comp.ref) known.add(comp.ref)
    }
    // Repack/outsourced varieties belong in the raw-material ledger, not the flour pool — keep them out
    // of the milled-flour adjustment picker (computeStock already omits them from `stock`; ProductConfig
    // productKeys can still add them back to `known`, so strip them here too).
    const nonMilled = await nonMilledVarietySet(res.locals.orgId)
    for (const v of nonMilled) known.delete(v)
    res.json({ horizonDays, stock, projection, knownVarieties: [...known].sort() })
  } catch (err) {
    console.error('[stock get]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

// Lightweight per-variety on-hand for floor cards (packer/miller/siever + managers).
router.get('/on-hand', requireAuth, async (_req, res) => {
  if (!FLOOR_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const stock = await computeStock(res.locals.orgId)
    const onHand: Record<string, number> = {}
    for (const v of Object.keys(stock)) onHand[v] = stock[v].onHand
    res.json(onHand)
  } catch (err) {
    console.error('[stock on-hand]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

// Varieties currently projected short within the horizon (for floor low-stock banners). L2.
router.get('/alerts', requireAuth, async (_req, res) => {
  if (!FLOOR_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const stock = await computeStock(res.locals.orgId)
    const projection = await projectShortfall(res.locals.orgId, stock, horizonDays)
    // Milled flour projected short within the horizon → "produce more".
    const flour = Object.keys(projection)
      .filter(v => projection[v].shortfallDay)
      .map(v => ({ grainVariety: v, shortfallDay: projection[v].shortfallDay, onHand: projection[v].onHand }))

    // Purchased materials (raw grain, repack, additive) at/below their red threshold → "reorder".
    const [mats, deltas] = await Promise.all([
      RawMaterial.find({ orgId: res.locals.orgId, active: true }).select('name category amberThreshold redThreshold unit').lean(),
      RawMaterialLedger.find({ orgId: res.locals.orgId }).select('rawMaterialId delta').lean(),
    ])
    const onHand = computeOnHandByMaterial(deltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))
    const materials = mats
      .map(m => {
        const oh = onHand[String(m._id)] ?? 0
        return { name: m.name as string, category: (m.category as string) ?? 'other', unit: (m.unit as string) ?? 'kg', onHand: oh, status: evaluateStatus(oh, m.amberThreshold as number, m.redThreshold as number) }
      })
      .filter(m => m.status === 'red' || m.status === 'out')
      .sort((a, b) => a.onHand - b.onHand)

    res.json({ flour, materials })
  } catch (err) {
    console.error('[stock alerts]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

// Consolidated stock alerts across ALL stock types for the dedicated Stock Alerts page. Read-only and
// open to any authenticated org user. Sections: milled flour (produce more) + purchased materials
// (raw grain / repack / additive) + packing materials, each low material at/below amber with its status.
router.get('/alerts-all', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const org = await Organization.findOne({ slug: orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const stock = await computeStock(orgId)
    const projection = await projectShortfall(orgId, stock, horizonDays)
    const flour = Object.keys(projection)
      .filter(v => projection[v].shortfallDay)
      .map(v => ({ grainVariety: v, shortfallDay: projection[v].shortfallDay, onHand: projection[v].onHand }))
      .sort((a, b) => (a.shortfallDay ?? '').localeCompare(b.shortfallDay ?? ''))

    // Raw grain / repack / additive at/below amber (grouped by category on the page).
    const [rawMats, rawDeltas] = await Promise.all([
      RawMaterial.find({ orgId, active: true }).select('name category amberThreshold redThreshold unit').lean(),
      RawMaterialLedger.find({ orgId }).select('rawMaterialId delta').lean(),
    ])
    const rawOnHand = computeOnHandByMaterial(rawDeltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))
    const rawMaterials = rawMats
      .map(m => ({ name: m.name as string, category: (m.category as string) ?? 'other', unit: (m.unit as string) ?? 'kg',
        onHand: rawOnHand[String(m._id)] ?? 0, status: evaluateStatus(rawOnHand[String(m._id)] ?? 0, m.amberThreshold as number, m.redThreshold as number) }))
      .filter(m => m.status === 'amber' || m.status === 'red' || m.status === 'out')
      .sort((a, b) => a.onHand - b.onHand)

    // Packing materials at/below amber.
    const [packMats, packDeltas] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).select('name category amberThreshold redThreshold unit').lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    ])
    const packOnHand = computeOnHand(packDeltas.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
    const packingMaterials = packMats
      .map(m => ({ name: m.name as string, category: (m.category as string) ?? '', unit: (m.unit as string) ?? 'units',
        onHand: packOnHand[String(m._id)] ?? 0, status: evaluateStatus(packOnHand[String(m._id)] ?? 0, m.amberThreshold as number, m.redThreshold as number) }))
      .filter(m => m.status === 'amber' || m.status === 'red' || m.status === 'out')
      .sort((a, b) => a.onHand - b.onHand)

    // Coverage: materials that can't fill firm open-order demand from stock (independent of the
    // threshold-based sections above — a material can be above its floor yet still short for a big order).
    let coverageShort: {
      inputId: string; name: string; typeLabel: string; category: string
      onHand: number; committed: number; shortfall: number; shortedPos: string[]
    }[] = []
    try {
      const coverage = await computeCoverage(orgId, new Date())
      coverageShort = coverage.materials
        .filter(m => m.status === 'short')
        .map(m => ({ inputId: m.inputId, name: m.name, typeLabel: m.typeLabel, category: m.category, onHand: m.onHand, committed: m.committed, shortfall: m.shortfall, shortedPos: m.shortedPos }))
    } catch (e) {
      console.error('[stock alerts-all coverage]', e)
    }

    res.json({ flour, rawMaterials, packingMaterials, coverageShort })
  } catch (err) {
    console.error('[stock alerts-all]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

// Packer declares a variety out-of-stock → cross-check vs the ledger; flag if it disagrees. L1b.
router.post('/declared-empty', requireAuth, async (req, res) => {
  if (!hasRole(res, 'packer')) return res.status(403).json({ error: 'forbidden' })
  const grainVariety = String(req.body?.grainVariety ?? '').trim()
  if (!grainVariety) return res.status(400).json({ error: 'variety_required' })
  try {
    const stock = await computeStock(res.locals.orgId)
    const onHand = stock[grainVariety]?.onHand ?? 0
    if (onHand > 0.5) {
      await StockFlag.create({
        orgId: res.locals.orgId, grainVariety,
        declaredBy: res.locals.uid, declaredByName: res.locals.displayName,
        systemOnHandKg: onHand, status: 'open',
      })
      return res.json({ flagged: true, onHand })
    }
    res.json({ flagged: false, onHand })
  } catch (err) {
    console.error('[stock declared-empty]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

router.get('/flags', requireAuth, async (_req, res) => {
  if (!STOCK_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const flags = await StockFlag.find({ orgId: res.locals.orgId, status: 'open' }).sort({ createdAt: -1 })
  res.json(flags)
})

router.post('/flags/:id/resolve', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const flag = await StockFlag.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'open' },
    { $set: { status: 'resolved', resolvedBy: res.locals.uid, resolvedAt: new Date() } },
  )
  if (!flag) return res.status(404).json({ error: 'flag_not_open' })
  res.json({ ok: true })
})

router.get('/adjustments', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const filter: Record<string, unknown> = { orgId: res.locals.orgId }
  if (req.query.variety) filter.grainVariety = String(req.query.variety)
  const items = await StockAdjustment.find(filter).sort({ createdAt: -1 }).limit(100)
  res.json(items)
})

router.post('/adjustments', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const grainVariety = String(req.body?.grainVariety ?? '').trim()
  const deltaKg = Number(req.body?.deltaKg)
  const reason = String(req.body?.reason ?? '').trim()
  if (!grainVariety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(deltaKg) || deltaKg === 0) return res.status(400).json({ error: 'invalid_delta' })
  if (!ADJUST_REASON_SET.has(reason)) return res.status(400).json({ error: 'invalid_reason' })
  // Deny-by-default: a repack/outsourced variety's stock lives in the raw-material ledger. Adjust it via
  // the "Repack Items Stock" form (POST /raw-materials/:id/adjust), never the milled-flour pool — else it
  // creates a phantom balance the pack-gate never reads. Closes the free-text write hole at the ledger.
  const nonMilled = await nonMilledVarietySet(res.locals.orgId)
  if (nonMilled.has(grainVariety)) return res.status(400).json({ error: 'variety_not_milled' })
  try {
    const adj = await StockAdjustment.create({
      orgId: res.locals.orgId, grainVariety, deltaKg, reason,
      createdBy: res.locals.uid,
    })
    res.json(adj)
  } catch (err) {
    console.error('[stock adjust]', err)
    res.status(400).json({ error: 'stock_adjust_failed' })
  }
})

// Physical-count reconciliation — preview the per-lot write-down (dry-run, no writes). plant_manager only.
router.post('/reconcile', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const variety = String(req.body?.variety ?? '').trim()
  const physicalKg = Number(req.body?.physicalKg)
  if (!variety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(physicalKg) || physicalKg < 0) return res.status(400).json({ error: 'invalid_physical' })
  try {
    res.json(await planVarietyReconcile(res.locals.orgId, variety, physicalKg))
  } catch (err) {
    if (err instanceof Error && err.message === 'variety_not_milled') return res.status(400).json({ error: 'variety_not_milled' })
    console.error('[stock reconcile preview]', err)
    res.status(400).json({ error: 'reconcile_failed' })
  }
})

// Commit the reconciliation — stamps writeOffKg on the oldest lots. plant_manager only.
router.post('/reconcile/commit', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const variety = String(req.body?.variety ?? '').trim()
  const physicalKg = Number(req.body?.physicalKg)
  if (!variety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(physicalKg) || physicalKg < 0) return res.status(400).json({ error: 'invalid_physical' })
  try {
    res.json(await commitVarietyReconcile(res.locals.orgId, variety, physicalKg, res.locals.uid))
  } catch (err) {
    if (err instanceof Error && err.message === 'variety_not_milled') return res.status(400).json({ error: 'variety_not_milled' })
    console.error('[stock reconcile commit]', err)
    res.status(400).json({ error: 'reconcile_failed' })
  }
})

// Generic physical-count reconciliation across inventory types (flour|raw|finished_goods|packing).
// plant_manager, inventory_manager, or supervisor across all four categories — widened from the
// per-category manual-adjust gates it replaces (flour's was STOCK_ROLES; raw/FG/packing's were
// plant_manager/inventory_manager only) so supervisor keeps/gains one uniform correction capability.
// Body: { itemId, physicalQty }. Preview is a dry-run; commit applies.
const RECONCILE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor']
function reconcileBody(req: import('express').Request):
  { itemId: string; physicalQty: number; adapter: ReturnType<typeof reconcileAdapter> } | { error: string } {
  const adapter = reconcileAdapter(String(req.params.category))
  if (!adapter) return { error: 'invalid_category' }
  const itemId = String(req.body?.itemId ?? '').trim()
  const physicalQty = Number(req.body?.physicalQty)
  if (!itemId) return { error: 'item_required' }
  if (!Number.isFinite(physicalQty) || physicalQty < 0) return { error: 'invalid_physical' }
  return { itemId, physicalQty, adapter }
}

router.post('/reconcile/:category/preview', requireAuth, async (req, res) => {
  if (!RECONCILE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const p = reconcileBody(req)
  if ('error' in p) return res.status(400).json({ error: p.error })
  try {
    res.json(await p.adapter!.plan(res.locals.orgId, p.itemId, p.physicalQty))
  } catch (err) {
    if (err instanceof Error && err.message === 'variety_not_milled') return res.status(400).json({ error: 'variety_not_milled' })
    console.error('[reconcile preview]', req.params.category, err); res.status(400).json({ error: 'reconcile_failed' })
  }
})

router.post('/reconcile/:category/commit', requireAuth, async (req, res) => {
  if (!RECONCILE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const p = reconcileBody(req)
  if ('error' in p) return res.status(400).json({ error: p.error })
  try {
    res.json(await p.adapter!.commit(res.locals.orgId, p.itemId, p.physicalQty, res.locals.uid))
  } catch (err) {
    if (err instanceof Error && err.message === 'variety_not_milled') return res.status(400).json({ error: 'variety_not_milled' })
    console.error('[reconcile commit]', req.params.category, err); res.status(400).json({ error: 'reconcile_failed' })
  }
})

export default router
