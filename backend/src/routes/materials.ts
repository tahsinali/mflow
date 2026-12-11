import { Router } from 'express'
import PackingMaterial from '../models/PackingMaterial'
import Vendor from '../models/Vendor'
import MaterialLedger from '../models/MaterialLedger'
import MaterialBom from '../models/MaterialBom'
import SystemFlag from '../models/SystemFlag'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import MaterialPO from '../models/MaterialPO'
import { requireAuth, hasRole } from '../middleware/auth'
import { evaluateStatus, flagsForOnHand, expandBomDemand, suggestOrderQty, groupLowByVendor, applyReceipt, reuseCreditDeltas } from '../services/materials'
import { onHandByMaterial } from '../services/ledgerOnHand'
import { walkProjection } from '../services/stock'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'
import { listPosByKind, submitPoByKind, approvePoByKind, rejectPoByKind, isApprover, parsePoLines, receiptStamp, parseReceiptPhotos, receiptPhotoEntries, lastLinePrices, restCreatedPo, autoCloseStamp, closePoShort, correctPoPrices, PRICE_CORRECT_CODE } from '../services/materialPoLifecycle'
import { notifyPoEvent } from '../services/email'
import { markPayableDueForPo } from '../services/accountEntries'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { reverseReceipt } from '../services/receiptReversal'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'packer', 'quality_manager']
// BOM editing now lives in the SKU Catalog (owned by plant/ops managers), so its write gate is wider
// than the inventory-only INV_ROLES — ops_manager manages the catalog and must be able to set BOMs.
const BOM_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager', 'quality_manager']
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor', 'quality_manager']

// Catalog with live on-hand + amber/red/out status.
router.get('/', requireAuth, async (_req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, onHand] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).lean(),
      onHandByMaterial(orgId),
    ])
    const items = materials.map(m => {
      const oh = onHand[String(m._id)] ?? 0
      return { ...m, onHand: oh, status: evaluateStatus(oh, m.amberThreshold, m.redThreshold) }
    })
    res.json({ items })
  } catch (err) {
    console.error('[materials get]', err)
    res.status(400).json({ error: 'materials_failed' })
  }
})

router.post('/', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const m = await PackingMaterial.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      category: b.category, name: b.name, size: b.size, productSku: b.productSku,
      tracking: b.tracking, unit: b.unit, preferredVendorId: b.preferredVendorId || undefined,
      parLevel: b.parLevel, amberThreshold: b.amberThreshold, redThreshold: b.redThreshold,
      orderMultiple: b.orderMultiple ?? 1,
      leadTimeDays: Number(b.leadTimeDays) || 0,
      unitCost: Number.isFinite(Number(b.unitCost)) && Number(b.unitCost) > 0 ? Number(b.unitCost) : undefined,
    })
    res.json({ id: m._id })
  } catch (err) {
    console.error('[materials create]', err)
    res.status(400).json({ error: 'materials_create_failed' })
  }
})

// ⚠️ '/:id' captures any single-segment PATCH (PATCH /<x>). Declare any literal single-segment
// PATCH route (e.g. PATCH /settings) ABOVE this line, or Express routes it here instead.
// See the mill-check-interval shadowing bug (millRuns.ts /config) for what this breaks.
router.patch('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const allow: Record<string, unknown> = {}
    for (const k of ['name', 'preferredVendorId', 'parLevel', 'amberThreshold',
      'redThreshold', 'orderMultiple', 'active', 'unit'])
      if (k in b) allow[k] = b[k]
    if ('leadTimeDays' in b) allow.leadTimeDays = Number(b.leadTimeDays)
    if ('unitCost' in b) allow.unitCost = Number(b.unitCost) > 0 ? Number(b.unitCost) : undefined
    const updated = await PackingMaterial.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId }, allow)
    if (updated === null) return res.status(404).json({ error: 'materials_not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials patch]', err)
    res.status(400).json({ error: 'materials_update_failed' })
  }
})

// Delete a packing material. Hard-deletes only when it has NO history (no ledger movements, and not
// referenced by any BOM or PO) — i.e. created by mistake. Otherwise deactivates it (active:false),
// which drops it from active lists and new BOM/PO picks while preserving stock/valuation history.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const id = req.params.id
    const orgId = res.locals.orgId
    const mat = await PackingMaterial.findOne({ _id: id, orgId })
    if (!mat) return res.status(404).json({ error: 'materials_not_found' })
    const [ledger, boms, pos] = await Promise.all([
      MaterialLedger.countDocuments({ orgId, materialId: id }),
      MaterialBom.countDocuments({ orgId, 'lines.materialId': id }),
      MaterialPO.countDocuments({ orgId, 'lines.materialId': id }),
    ])
    if (ledger + boms + pos === 0) {
      await PackingMaterial.deleteOne({ _id: id, orgId })
      return res.json({ ok: true, deleted: true })
    }
    mat.set('active', false)
    await mat.save()
    res.json({ ok: true, deleted: false, deactivated: true, refs: { ledger, boms, pos } })
  } catch (err) {
    console.error('[materials delete]', err)
    res.status(400).json({ error: 'materials_delete_failed' })
  }
})

// Signed-delta manual adjustment of a packing material's on-hand (WS-4 #12). Append-only ledger
// row, reason ∈ the 5 shared adjustment reasons (stored in note for reporting).
router.get('/vendors', requireAuth, async (_req, res) => {
  // Read-only vendor list. Available to every PO raiser plus ops_manager (who has the Vendors page
  // and raises consumable POs) — a superset of PO_RAISE_ROLES, without letting ops raise other kinds.
  if (![...PO_RAISE_ROLES, 'ops_manager'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const vendors = await Vendor.find({ orgId: res.locals.orgId, active: true }).lean()
    res.json({ vendors })
  } catch (err) {
    console.error('[vendors list]', err)
    res.status(400).json({ error: 'vendors_list_failed' })
  }
})

// Allowlisted AP-terms fields, shared by vendor create + patch. Validates term days + billing email.
function pickVendorTerms(b: any): Record<string, unknown> | { error: string } {
  const out: Record<string, unknown> = {}
  if (b.paymentTermsDays !== undefined) {
    const d = Number(b.paymentTermsDays)
    if (!Number.isInteger(d) || d < 0 || d > 365) return { error: 'invalid_terms' }
    out.paymentTermsDays = d
  }
  if (b.billingEmail !== undefined) {
    const e = String(b.billingEmail ?? '').trim().toLowerCase()
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return { error: 'invalid_email' }
    out.billingEmail = e
  }
  if (b.sendReminders !== undefined) out.sendReminders = !!b.sendReminders
  return out
}

router.post('/vendors', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const terms = pickVendorTerms(b)
    if ('error' in terms) return res.status(400).json({ error: terms.error })
    const v = await Vendor.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      name: b.name, address: b.address, gstin: b.gstin, contact: b.contact, ...terms,
    })
    res.json({ id: v._id })
  } catch (err) {
    console.error('[vendor create]', err)
    res.status(400).json({ error: 'vendor_create_failed' })
  }
})

// Edit a vendor's AP terms / billing email (managers only).
router.patch('/vendors/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const terms = pickVendorTerms(req.body ?? {})
    if ('error' in terms) return res.status(400).json({ error: terms.error })
    if (Object.keys(terms).length === 0) return res.status(400).json({ error: 'nothing_to_update' })
    const v = await Vendor.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set: terms })
    if (!v) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[vendor patch]', err)
    res.status(400).json({ error: 'vendor_update_failed' })
  }
})

// GET /materials/needs-bom — list clientSkus with an open needs_bom flag; INV_ROLES only.
router.get('/needs-bom', requireAuth, async (_req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const flags = await SystemFlag.find({ orgId: res.locals.orgId, type: 'needs_bom', status: 'open' }).lean()
    const items = flags.map(f => ({
      clientSku: (f.payload as any)?.clientSku as string,
      message: f.message,
    })).filter(i => i.clientSku)
    res.json({ items })
  } catch (err) {
    console.error('[materials needs-bom]', err)
    res.status(400).json({ error: 'materials_needs_bom_failed' })
  }
})

// GET /materials/boms — productSkus that have a BOM (with line count), for SKU-Catalog highlighting.
// ?lines=1 adds each BOM's lines (material + qty per unit) — the SKU Catalog's BOM CSV download / bulk edit.
router.get('/boms', requireAuth, async (req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const boms = await MaterialBom.find({ orgId: res.locals.orgId }).select('productSku lines').lean()
    const withLines = req.query.lines === '1'
    res.json({ items: boms.map(b => ({ productSku: b.productSku, lineCount: b.lines?.length ?? 0,
      ...(withLines ? { lines: (b.lines ?? []).map((l: any) => ({ materialId: String(l.materialId), qty: l.qty })) } : {}) })) })
  } catch (err) {
    console.error('[materials boms]', err)
    res.status(400).json({ error: 'materials_boms_failed' })
  }
})

router.get('/bom/:sku', requireAuth, async (req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const bom = await MaterialBom.findOne({ orgId: res.locals.orgId, productSku: req.params.sku }).lean()
    res.json({ lines: bom?.lines ?? [] })
  } catch (err) {
    console.error('[materials bom]', err)
    res.status(400).json({ error: 'materials_bom_failed' })
  }
})

// PUT /materials/bom/:sku — upsert MaterialBom for clientSku; INV_ROLES only.
// Also resolves any open needs_bom flag for this sku.
router.put('/bom/:sku', requireAuth, async (req, res) => {
  if (!BOM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const lines = (req.body.lines ?? []).map((l: any) =>
      ({ materialId: l.materialId, qty: Number(l.qty) || 0, isDefault: l.isDefault !== false }))
    // Packaging mode must be unambiguous: a BOM may carry labels (sticker mode) OR a printed
    // pouch (printed-pouch mode), never both and never neither article-category.
    if (lines.length) {
      const mats = await PackingMaterial.find({
        _id: { $in: lines.map((l: any) => l.materialId) }, orgId: res.locals.orgId,
      }).select('category').lean()
      const cats = new Set(mats.map(m => m.category as string))
      const hasLabel = cats.has('front_label') || cats.has('back_label') || cats.has('jar_label')
      const hasPrinted = cats.has('printed_pouch')
      if (hasLabel === hasPrinted) return res.status(400).json({ error: 'ambiguous_packaging_mode' })
      const hasBlank = cats.has('blank_pouch') || cats.has('jar')
      if (hasPrinted && hasBlank) return res.status(400).json({ error: 'ambiguous_packaging_mode' })
    }
    await MaterialBom.findOneAndUpdate(
      { orgId: res.locals.orgId, productSku: req.params.sku },
      { $set: { lines, updatedBy: res.locals.uid } },
      { upsert: true },
    )
    await SystemFlag.updateMany(
      { orgId: res.locals.orgId, type: 'needs_bom', status: 'open', 'payload.clientSku': req.params.sku },
      { status: 'resolved', resolvedAt: new Date() },
    )
    res.json({ ok: true })
  } catch (err) {
    console.error('[material bom put]', err)
    res.status(400).json({ error: 'materials_bom_failed' })
  }
})

router.post('/scrap', requireAuth, async (req, res) => {
  if (!['packer', 'supervisor', 'plant_manager', 'inventory_manager'].some(r => hasRole(res, r)))
    return res.status(403).json({ error: 'forbidden' })
  try {
    const qty = Math.abs(Number(req.body.qty)) || 0
    if (!req.body.materialId || qty <= 0) return res.status(400).json({ error: 'materials_scrap_invalid' })
    const mat = await PackingMaterial.findOne({ _id: req.body.materialId, orgId: res.locals.orgId }).lean()
    if (!mat) return res.status(404).json({ error: 'materials_not_found' })
    await MaterialLedger.create({
      orgId: res.locals.orgId, materialId: req.body.materialId, delta: -qty,
      reason: 'misprint', jobId: req.body.jobId || undefined, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials scrap]', err)
    res.status(400).json({ error: 'materials_scrap_failed' })
  }
})

// POST /materials/:id/flag-low — any authenticated staff can flag a material as low.
const ALL_STAFF_ROLES = [
  'plant_manager', 'ops_manager', 'quality_manager', 'supervisor',
  'miller', 'inventory_manager', 'siever', 'packer',
]
router.post('/:id/flag-low', requireAuth, async (req, res) => {
  if (!ALL_STAFF_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const materialId = req.params.id
    const m = await PackingMaterial.findOne({ _id: materialId, orgId: res.locals.orgId }).lean()
    if (!m) return res.status(404).json({ error: 'materials_not_found' })
    const existing = await SystemFlag.findOne({
      orgId: res.locals.orgId, type: 'low_stock', status: 'open',
      'payload.materialId': String(m._id),
    })
    if (existing) return res.json({ ok: true, deduped: true })
    await SystemFlag.create({
      orgId: res.locals.orgId, type: 'low_stock', severity: 'warning',
      audience: ['inventory_manager', 'plant_manager'],
      message: `Low stock flagged: ${m.name}`, source: 'packing_materials',
      payload: { materialId: String(m._id) }, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials flag-low]', err)
    res.status(400).json({ error: 'materials_flag_failed' })
  }
})

// GET /materials/leftovers — open packing_leftover flags with material names. INV_ROLES.
router.get('/leftovers', requireAuth, async (_req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const flags = await SystemFlag.find({ orgId, type: 'packing_leftover', status: 'open' })
      .sort({ createdAt: -1 }).lean()
    const matIds = flags.flatMap(f => ((f.payload as any)?.materials ?? []).map((m: any) => m.materialId))
    const mats = await PackingMaterial.find({ _id: { $in: matIds }, orgId }).select('name').lean()
    const nameById = new Map(mats.map(m => [String(m._id), m.name as string]))
    const items = flags.map(f => {
      const p = f.payload as any
      return {
        flagId: String(f._id), jobId: p?.jobId ?? null, batchCode: p?.batchCode ?? null,
        delta: p?.delta ?? 0,
        materials: (p?.materials ?? []).map((m: any) => ({
          materialId: m.materialId, name: nameById.get(String(m.materialId)) ?? m.materialId,
          qtyPerUnit: m.qtyPerUnit,
        })),
      }
    })
    res.json({ items })
  } catch (err) {
    console.error('[materials leftovers]', err)
    res.status(400).json({ error: 'materials_leftovers_failed' })
  }
})

// POST /materials/leftover/:flagId/resolve — reuse (credit ledger) or discard (record only). INV_ROLES.
router.post('/leftover/:flagId/resolve', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const decision = req.body?.decision
  if (decision !== 'reuse' && decision !== 'discard') return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const flag = await SystemFlag.findOne({ _id: req.params.flagId, orgId, type: 'packing_leftover', status: 'open' })
    if (!flag) return res.status(404).json({ error: 'leftover_not_found' })
    const p = flag.get('payload') as any
    if (decision === 'reuse') {
      const materials = (p?.materials ?? []) as { materialId: string; qtyPerUnit: number }[]
      const delta = Number(p?.delta) || 0
      if (delta > 0 && materials.length) {
        const credits = reuseCreditDeltas(materials, delta)
        await MaterialLedger.insertMany(credits.map(c => ({
          orgId, materialId: c.materialId, delta: c.delta, reason: 'leftover_reuse',
          jobId: p?.jobId ?? undefined, createdBy: res.locals.uid,
        })))
      }
    }
    flag.set('status', 'resolved')
    flag.set('resolvedBy', res.locals.uid)
    flag.set('resolvedAt', new Date())
    flag.set('payload', { ...p, decision })
    await flag.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials leftover resolve]', err)
    res.status(400).json({ error: 'materials_leftover_resolve_failed' })
  }
})

// GET /materials/alerts — reactive threshold flags + projected shortfall; INV_ROLES + supervisor.
router.get('/alerts', requireAuth, async (_req, res) => {
  if (![...INV_ROLES, 'supervisor'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const org = await Organization.findOne({ slug: orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const [materials, onHand, boms] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).lean(),
      onHandByMaterial(orgId),
      MaterialBom.find({ orgId }).lean(),
    ])
    const reactive = flagsForOnHand(materials.map(m => ({
      id: String(m._id), onHand: onHand[String(m._id)] ?? 0,
      amber: m.amberThreshold, red: m.redThreshold,
    })))
    // Projected: jobs with a deliveryDeadline inside the horizon, grouped by SKU.
    const until = new Date(); until.setDate(until.getDate() + horizonDays)
    const jobs = await ProductionJob.find({
      orgId, clientSku: { $ne: null },
      deliveryDeadline: { $lte: until },
      status: { $nin: ['completed', 'dispatched', 'cancelled'] },
    }).select('clientSku targetUnits deliveryDeadline').lean()
    const demand = expandBomDemand(
      boms.map(b => ({
        sku: b.productSku,
        lines: (b.lines as Array<{ materialId: unknown; qty: number; isDefault: boolean }>).map(l => ({
          materialId: String(l.materialId),
          qty: l.qty,
          isDefault: l.isDefault,
        })),
      })),
      jobs
        .filter(j => j.clientSku)
        .map(j => ({ sku: String(j.clientSku), units: Number(j.targetUnits) || 0 })),
    )
    const projected = Object.entries(demand)
      .map(([materialId, d]) => {
        const p = walkProjection(onHand[materialId] ?? 0, [{ day: until.toISOString().slice(0, 10), supply: 0, demand: d }])
        return { materialId, demand: d, shortfall: p.shortfallDay !== null }
      })
      .filter(x => x.shortfall)
    res.json({ horizonDays, reactive, projected })
  } catch (err) {
    console.error('[materials alerts]', err)
    res.status(400).json({ error: 'materials_alerts_failed' })
  }
})

router.post('/po/draft', requireAuth, async (_req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, onHand] = await Promise.all([
      PackingMaterial.find({ orgId, active: true, preferredVendorId: { $ne: null } }).lean(),
      onHandByMaterial(orgId),
    ])
    const low = materials.map(m => ({
      materialId: String(m._id), vendorId: String(m.preferredVendorId),
      qty: suggestOrderQty(m.parLevel, onHand[String(m._id)] ?? 0, m.orderMultiple),
    })).filter(x => x.qty > 0)
    const grouped = groupLowByVendor(low)
    // Seed the estimated cost from each material's standard cost so low-stock drafts arrive pre-priced.
    const costOf = new Map(materials.map(m => [String(m._id), m.unitCost]))
    const created: string[] = []
    let seq = 0
    for (const [vendorId, lines] of Object.entries(grouped)) {
      const po = await MaterialPO.create({
        orgId, vendorId, createdBy: res.locals.uid, createdByName: res.locals.displayName || '', status: 'draft',
        poNumber: `PM-${Date.now()}-${++seq}`,
        lines: lines.map(l => ({ materialId: l.materialId, qtyOrdered: l.qty,
          ...(Number(costOf.get(l.materialId)) > 0 ? { estUnitCost: Number(costOf.get(l.materialId)) } : {}) })),
      })
      created.push(String(po._id))
    }
    res.json({ created })
  } catch (err) {
    console.error('[material po draft]', err)
    res.status(400).json({ error: 'materials_po_draft_failed' })
  }
})

// POST /materials/po/adhoc — raise a draft PO for explicitly chosen lines (manual pick or
// "create from flag"). Supervisor/INV. One PO, one vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const vendorId = String(req.body?.vendorId || '')
    const lines = parsePoLines(req.body?.lines)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId: res.locals.orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    const foundMats = await PackingMaterial.find({
      _id: { $in: lines.map(l => l.materialId) }, orgId: res.locals.orgId,
    }).select('_id').lean()
    const foundMatIds = new Set(foundMats.map(m => String(m._id)))
    if (lines.some(l => !foundMatIds.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({
      orgId: res.locals.orgId, vendorId, createdBy: res.locals.uid, createdByName: res.locals.displayName || '', status: 'draft',
      poNumber: `PM-${Date.now()}`,
      lines,
    })
    const status = await restCreatedPo(res, po)
    res.json({ id: po._id, status })
  } catch (err) {
    console.error('[material po adhoc]', err)
    res.status(400).json({ error: 'materials_po_adhoc_failed' })
  }
})

router.get('/po', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const [pos, lastPrices] = await Promise.all([
      listPosByKind(res, 'packing', req.query.from as string, req.query.to as string),
      lastLinePrices(res.locals.orgId, 'packing'),
    ])
    res.json({ pos, lastPrices })
  } catch (err) {
    console.error('[material po list]', err)
    res.status(400).json({ error: 'materials_po_list_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'packing' })
    const status = po?.get('status')
    if (!po || (status !== 'draft' && status !== 'pending_approval')) return res.status(409).json({ error: 'materials_po_locked' })
    // A submitted (pending) PO is out of the requester's hands — only an approver may still adjust it.
    if (status === 'pending_approval' && !isApprover(res)) return res.status(403).json({ error: 'forbidden' })
    if (Array.isArray(req.body.lines)) {
      const lines = parsePoLines(req.body.lines)
      // IDOR guard: every line must reference a PackingMaterial in the caller's org — a PATCH must
      // not be able to inject another tenant's materialId (which the PDF would then resolve).
      const found = await PackingMaterial.find({ _id: { $in: lines.map(l => l.materialId) }, orgId: res.locals.orgId }).select('_id').lean()
      const ok = new Set(found.map(m => String(m._id)))
      if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
      po.set('lines', lines)
    }
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[material po patch]', err)
    res.status(400).json({ error: 'materials_po_update_failed' })
  }
})

// Submit a draft: an approver (plant/inventory mgr) approves it outright; anyone else parks it in
// pending_approval and gets the "submitted for approval" message. Gated to PO raisers.
router.post('/po/:id/submit', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await submitPoByKind(res, 'packing', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'materials_po_not_submittable' })
    res.json(r)
  } catch (err) {
    console.error('[material po submit]', err)
    res.status(400).json({ error: 'materials_po_submit_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await approvePoByKind(res, 'packing', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'materials_po_not_approvable' })
    res.json(r)
  } catch (err) {
    console.error('[material po approve]', err)
    res.status(400).json({ error: 'materials_po_approve_failed' })
  }
})

// Reject = hard delete a draft/pending PO. Approver deletes any; creator deletes own un-submitted draft.
router.delete('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await rejectPoByKind(res, 'packing', req.params.id)
    if ('error' in r) {
      const code = r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : 409
      return res.status(code).json({ error: r.error })
    }
    res.json(r)
  } catch (err) {
    console.error('[material po reject]', err)
    res.status(400).json({ error: 'materials_po_reject_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'packing' }).populate('vendorId').lean()
    if (!po || po.status === 'draft' || po.status === 'pending_approval') return res.status(409).json({ error: 'materials_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
    const mats = await PackingMaterial.find({ _id: { $in: po.lines.map((l: any) => l.materialId) }, orgId })
      .select('name unit').lean()
    const nameOf = new Map(mats.map(m => [String(m._id), m]))
    await MaterialPO.updateOne({ _id: po._id },
      { pdfGeneratedAt: new Date(), ...(po.status === 'approved' ? { status: 'sent' } : {}) })
    const company = (org as any)?.company ?? {}
    const vendor = po.vendorId as any
    const totals = computePoTotals(
      po.lines.map((l: any) => ({ name: nameOf.get(String(l.materialId))?.name ?? 'Item', qty: l.qtyOrdered,
        unitCost: l.unitCost ?? l.estUnitCost, gstRate: l.gstRate })),
      company.gstin, vendor?.gstin,
    )
    streamPoPdf(res, {
      company: {
        legalName: company.legalName ?? (org as any)?.name, gstin: company.gstin, pan: company.pan,
        billingAddress: company.billingAddress, shippingAddress: company.shippingAddress,
        contactPhone: company.contactPhone, contactEmail: company.contactEmail, logo: company.logo,
      },
      vendor: { name: vendor?.name ?? 'Vendor', address: vendor?.address, gstin: vendor?.gstin },
      meta: {
        poNumber: po.poNumber, poDate: new Date(po.createdAt).toISOString().slice(0, 10),
        status: po.status,
      },
      lines: totals.lines.map(l => ({ name: l.name, qty: l.qty, unitCost: l.unitCost,
        taxable: l.taxable, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.total })),
      totals: { grandTotal: totals.grandTotal, amountWords: totals.amountWords },
    })
  } catch (err) {
    console.error('[material po pdf]', err)
    res.status(400).json({ error: 'materials_po_pdf_failed' })
  }
})

// Correct the ₹/unit on an approved-or-later PO. Quantities are frozen once a PO is approved and a
// wrong one is caught on the floor anyway — but a fat-fingered PRICE only surfaces when the ₹ lands on
// the Payables page, long after every edit path has shut. This reopens that one field: it rewrites the
// line prices, the cost stamped on any lots they minted, and the payable's amount. Nothing else moves —
// no status change, no reopening, no un-settling. Approvers only; it restates what the business owes.
router.post('/po/:id/prices', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await correctPoPrices(res, 'packing', req.params.id, req.body?.prices)
    if ('error' in r) return res.status(PRICE_CORRECT_CODE[r.error]).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[packing po prices]', err)
    res.status(400).json({ error: 'packing_po_price_correct_failed' })
  }
})

router.post('/po/:id/receive', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'packing' })
    if (!po) return res.status(409).json({ error: 'materials_po_not_receivable' })

    // Idempotency: a repeat receive carrying a token we've already applied is a no-op. Must run
    // BEFORE the status gate below — a fully-received PO flips to status 'received', which would
    // otherwise 409 a legitimate retry (double-click / network retry) before we ever inspect the token.
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })

    if (!['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'materials_po_not_receivable' })
    const photos = parseReceiptPhotos(req.body)
    if (photos.length === 0) return res.status(400).json({ error: 'receipt_photo_required' })
    const received: Record<number, number> = {}
    const costByIdx: Record<number, number> = {}
    for (const r of (req.body.received ?? [])) {
      const i = Number(r.index)
      received[i] = Math.max(0, Number(r.qty) || 0)
      if (r.cost != null && Number.isFinite(Number(r.cost)) && Number(r.cost) >= 0) costByIdx[i] = Number(r.cost)
    }
    // Soft over-receipt gate: 409 unless the caller confirmed the over-ship.
    const overLines = overReceiptBlocked(
      (po.get('lines') as any[]).map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })),
      received, req.body?.confirmOverReceipt === true)
    if (overLines.length) return res.status(409).json({ error: 'over_receipt_confirm_required', overLines })
    const lines = (po.get('lines') as any[]).map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived }))
    const result = applyReceipt(lines, received)
    // Ledger: one receipt row per received line.
    // Each receipt row carries what it cost: the receiver's price, else the PO line's (same rule as a raw lot) — MIS
    // prices packing from these, as at the month's end.
    const priceOf = (l: any, i: number) => { const p = costByIdx[i] ?? Number(l.unitCost ?? l.estUnitCost); return Number.isFinite(p) && p > 0 ? p : undefined }
    const rows = (po.get('lines') as any[]).map((l, i) => ({ materialId: l.materialId, delta: received[i] ?? 0, unitCost: priceOf(l, i) }))
      .filter(r => r.delta > 0)
      .map(r => ({ orgId, materialId: r.materialId, delta: r.delta, reason: 'receipt', unitCost: r.unitCost,
        poId: po._id, createdBy: res.locals.uid }))
    if (rows.length) await MaterialLedger.insertMany(rows)
    // Capture the actual cost per received line (updates the estimate).
    ;(po.get('lines') as any[]).forEach((l, i) => {
      l.qtyReceived = result.lines[i].qtyReceived
      if (costByIdx[i] != null) l.unitCost = costByIdx[i]
    })
    // One self-describing receipt entry per event: the first photo carries the token/lines (packing
    // has no lots, so no lotIds), extra photos are attached to the same event as additional photo rows.
    const receiptLines = (po.get('lines') as any[])
      .map((l, i) => ({ index: i, materialId: l.materialId, qty: received[i] ?? 0, unitCost: costByIdx[i] }))
      .filter(rl => rl.qty > 0)
    const entries = receiptPhotoEntries(res, photos) as any[]
    entries[0] = { ...entries[0], receiptToken: token, lines: receiptLines }
    ;(po.get('receipts') as any[]).push(...entries)
    po.set(receiptStamp(res))
    po.set('status', result.status)
    if (result.status === 'closed') po.set(autoCloseStamp(res))   // every line now fully received
    await po.save()
    void notifyPoEvent(orgId, String(po._id), 'received')
    if (result.status === 'closed') void markPayableDueForPo(orgId, po).catch(() => {})
    res.json({ status: result.status })
  } catch (err) {
    console.error('[material po receive]', err)
    res.status(400).json({ error: 'materials_po_receive_failed' })
  }
})

// Short-close a receivable packing PO → terminal 'closed' (closeReason 'short_closed').
router.post('/po/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await closePoShort(res, 'packing', req.params.id)
    if ('error' in r) return res.status(409).json({ error: 'materials_po_not_closable' })
    res.json(r)
  } catch (err) {
    console.error('[material po close]', err)
    res.status(400).json({ error: 'materials_po_close_failed' })
  }
})

const REVERSE_CODE: Record<string, number> = {
  receipt_not_found: 404, po_not_found: 404, receipt_already_reversed: 409, receipt_not_reversible: 409,
}

router.post('/po/:id/receipts/:receiptId/reverse', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const out = await reverseReceipt({ orgId: res.locals.orgId, poId: String(req.params.id),
      receiptId: String(req.params.receiptId), by: res.locals.uid })
    res.json(out)
  } catch (err: any) {
    const code = REVERSE_CODE[err?.message]
    if (code) return res.status(code).json({ error: err.message })
    console.error('[materials receipt reverse]', err)
    res.status(400).json({ error: 'materials_receipt_reverse_failed' })
  }
})

router.post('/stock-in', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    // Signed delta: a positive qty adds stock (stock_in), a negative reduces it (adjustment).
    // Zero/non-finite is rejected. Negatives are logged under 'adjustment' so they don't pollute
    // stock_in inflow metrics.
    const qty = Number(req.body.qty)
    if (!req.body.materialId || !Number.isFinite(qty) || qty === 0) return res.status(400).json({ error: 'materials_stockin_invalid' })
    const mat = await PackingMaterial.findOne({ _id: req.body.materialId, orgId: res.locals.orgId }).lean()
    if (!mat) return res.status(404).json({ error: 'materials_not_found' })
    await MaterialLedger.create({ orgId: res.locals.orgId, materialId: req.body.materialId,
      delta: qty, reason: qty > 0 ? 'stock_in' : 'adjustment', note: req.body.note, createdBy: res.locals.uid })
    res.json({ ok: true })
  } catch (err) {
    console.error('[material stock-in]', err)
    res.status(400).json({ error: 'materials_stockin_failed' })
  }
})

export default router
