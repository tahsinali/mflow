import { Router } from 'express'
import ClientSkuMapping from '../models/ClientSkuMapping'
import PriceChange from '../models/PriceChange'
import ProductionJob from '../models/ProductionJob'
import PoDraft from '../models/PoDraft'
import { ensureProductConfig, resolveNewSkuFlags } from '../services/skuDetermination'
import { requireAuth, hasRole } from '../middleware/auth'
import { shortNameMap } from '../services/clientShortNames'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'ops_manager', 'quality_manager']
const MODES = ['in_house', 'outsourced', 'repack']
const FORMS = ['pouch', 'jar', 'carton']

// Our catalog code (ourSku) is what the Task Planner and reporting group by: two spellings of one
// product are two products. So codes are normalised, must look like MS-SHARBATI-1KG, and a code that
// does not exist yet is refused unless the caller explicitly says it is new (the picker's "Add new").
const OUR_SKU_RE = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/
export function normalizeOurSku(raw: unknown): string | null {
  const s = String(raw ?? '').toUpperCase().replace(/\s+/g, '')
  return s || null
}
export async function checkOurSku(orgId: string, code: string | null, isNew: boolean): Promise<null | 'invalid_our_sku' | 'unknown_our_sku'> {
  if (!code) return null
  if (!OUR_SKU_RE.test(code)) return 'invalid_our_sku'
  if (isNew) return null
  return (await ClientSkuMapping.exists({ orgId, ourSku: code })) ? null : 'unknown_our_sku'
}

// List mappings (optionally filter by status / client). Pending ones surface first.
router.get('/', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const filter: Record<string, unknown> = { orgId: res.locals.orgId }
  if (req.query.status) filter.status = String(req.query.status)
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const [items, shortNames] = await Promise.all([
    ClientSkuMapping.find(filter).sort({ status: 1, updatedAt: -1 }).limit(500),
    shortNameMap(res.locals.orgId),
  ])
  res.json(items.map(it => ({ ...it.toObject(), clientShortName: shortNames.get(it.get('clientGstin')) ?? null })))
})

// The picker's options: every catalog code in use, with a representative label and how many client SKUs share it.
router.get('/our-skus', requireAuth, async (_req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const rows = await ClientSkuMapping.aggregate([
    { $match: { orgId: res.locals.orgId, ourSku: { $nin: [null, ''] } } },
    { $group: { _id: '$ourSku', label: { $first: '$productLabel' }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ])
  res.json(rows.map(r => ({ code: r._id, label: r.label ?? '', count: r.count })))
})

// Narrow read for receipt roles — returns ONLY outsourced SKUs with no pricing fields.
// Must be placed before /:id routes so the literal path is not shadowed.
const RECEIPT_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager', 'quality_manager']
router.get('/outsourced', requireAuth, async (req, res) => {
  if (!RECEIPT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const items = await ClientSkuMapping.find(
    { orgId: res.locals.orgId, productionMode: 'outsourced' },
    { clientSku: 1, productLabel: 1 },
  ).lean()
  res.json(items)
})

// Manually define a finished-goods SKU. The PO parser is the fast path for seeding, not the only
// one — this is the "Add SKU" the other config pages already have. Client is optional: an own-brand
// product with no buyer yet attaches to an INTERNAL client sentinel, and clientSku (the operational
// key on jobs/lots/dispatch) falls back to ourSku so it's always populated.
router.post('/', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const productLabel = String(b.productLabel ?? '').trim()
  const ourSku = normalizeOurSku(b.ourSku) ?? ''
  const clientSku = String(b.clientSku ?? '').trim() || ourSku    // house SKU ⇒ clientSku = ourSku
  if (!productLabel || !clientSku) return res.status(400).json({ error: 'invalid_value' })
  const skuErr = await checkOurSku(res.locals.orgId, ourSku || null, b.newOurSku === true)
  if (skuErr) return res.status(skuErr === 'unknown_our_sku' ? 409 : 400).json({ error: skuErr })
  const clientGstin = String(b.clientGstin ?? '').trim() || 'INTERNAL'
  const psgNum = Number(b.packSizeGrams)
  const hasPsg = Number.isFinite(psgNum) && psgNum > 0

  // Soft duplicate guard: WARN (don't block) when this client already has a SKU with the same label +
  // pack size — the footgun that let two identical '2x Protein Flour 400g' SKUs coexist. The operator
  // resubmits with force:true to proceed (a legitimately new size/variant differs on pack size).
  if (b.force !== true) {
    const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
    const target = norm(productLabel)
    const siblings = await ClientSkuMapping.find(
      { orgId: res.locals.orgId, clientGstin, clientSku: { $ne: clientSku } },
      { clientSku: 1, productLabel: 1, packSizeGrams: 1 },
    ).lean()
    const dup = siblings.find(s =>
      norm(s.productLabel) === target && (hasPsg ? Number(s.packSizeGrams) === psgNum : true))
    if (dup) return res.status(409).json({
      error: 'possible_duplicate',
      match: { clientSku: dup.clientSku, productLabel: dup.productLabel, packSizeGrams: dup.packSizeGrams ?? null },
    })
  }

  const doc: Record<string, unknown> = {
    orgId: res.locals.orgId,
    clientGstin,
    clientName: String(b.clientName ?? '').trim() || 'Own Brand',
    clientSku, ourSku: ourSku || null, productLabel,
    grainVariety: (typeof b.grainVariety === 'string' && b.grainVariety.trim()) ? b.grainVariety.trim() : null,
    packForm: FORMS.includes(b.packForm) ? b.packForm : 'pouch',
    productionMode: MODES.includes(b.productionMode) ? b.productionMode : 'in_house',
    status: 'confirmed',                                          // user-authored ⇒ trusted, not an LLM proposal
    confirmedBy: res.locals.uid, confirmedAt: new Date(),
  }
  if (typeof b.shortLabel === 'string' && b.shortLabel.trim()) doc.shortLabel = b.shortLabel.trim()
  const psg = Number(b.packSizeGrams); if (Number.isFinite(psg) && psg > 0) doc.packSizeGrams = psg
  for (const k of ['nlc', 'mrp', 'sellingPrice'] as const) {
    const n = Number(b[k]); if (b[k] !== undefined && b[k] !== '' && Number.isFinite(n) && n >= 0) doc[k] = n
  }
  const gst = Number(b.gstRate); if (b.gstRate !== undefined && Number.isFinite(gst) && gst >= 0 && gst <= 100) doc.gstRate = gst

  try {
    const m = await ClientSkuMapping.create(doc)
    await resolveNewSkuFlags(res.locals.orgId, clientGstin, clientSku, res.locals.uid)
    await ensureProductConfig(res.locals.orgId, (m.get('grainVariety') as string) ?? null, m.get('productionMode'), res.locals.uid)
    res.json(m)
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ error: 'duplicate_sku' })   // (client, clientSku) exists
    console.error('[sku create]', err)
    res.status(400).json({ error: 'sku_create_failed' })
  }
})

// Edit a mapping's determined fields (corrections from the catalog UI).
router.patch('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const set: Record<string, unknown> = {}
  if (typeof b.grainVariety === 'string' || b.grainVariety === null) set.grainVariety = b.grainVariety
  if (typeof b.productLabel === 'string' && b.productLabel.trim()) set.productLabel = b.productLabel.trim()
  if (typeof b.shortLabel === 'string') set.shortLabel = b.shortLabel.trim()   // '' clears it
  if (typeof b.ourSku === 'string') {
    const code = normalizeOurSku(b.ourSku)                 // '' clears the alias
    const skuErr = await checkOurSku(res.locals.orgId, code, b.newOurSku === true)
    if (skuErr) return res.status(skuErr === 'unknown_our_sku' ? 409 : 400).json({ error: skuErr })
    set.ourSku = code
  }
  if (b.packSizeGrams !== undefined) { const n = Number(b.packSizeGrams); if (Number.isFinite(n) && n > 0) set.packSizeGrams = n }
  if (FORMS.includes(b.packForm)) set.packForm = b.packForm
  if (MODES.includes(b.productionMode)) set.productionMode = b.productionMode
  // Packed from rolls on the FFS: the Task Planner plans it as its own row with no pouch prep.
  if (typeof b.onRolls === 'boolean') set.onRolls = b.onRolls
  // Price master (₹/unit). Empty string / null clears a price; non-negative numbers set it.
  for (const k of ['nlc', 'mrp', 'sellingPrice'] as const) {
    if (b[k] === '' || b[k] === null) set[k] = null
    else if (b[k] !== undefined) { const n = Number(b[k]); if (Number.isFinite(n) && n >= 0) set[k] = n }
  }
  if (b.gstRate !== undefined) { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0 && n <= 100) set.gstRate = n }
  if (b.noiceSkuCode === '' || b.noiceSkuCode === null) set.noiceSkuCode = null   // clears it
  else if (typeof b.noiceSkuCode === 'string') set.noiceSkuCode = b.noiceSkuCode.trim()
  if (Object.keys(set).length === 0) return res.status(400).json({ error: 'nothing_to_update' })
  try {
    // Read the prices before the write so a change can be recorded with what it replaced. Logging the
    // discrepancy path alone would leave a hole in the trail exactly where someone edits by hand.
    const prev = await ClientSkuMapping.findOne({ _id: req.params.id, orgId: res.locals.orgId })
      .select('nlc mrp sellingPrice clientGstin clientSku productLabel').lean() as any
    const m = await ClientSkuMapping.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set: set }, { new: true })
    if (!m) return res.status(404).json({ error: 'not_found' })
    if (prev) {
      for (const k of ['nlc', 'mrp', 'sellingPrice'] as const) {
        if (!(k in set)) continue
        const before = prev[k] ?? null
        const after = (set[k] as number | null) ?? null
        if (before === after) continue
        // Non-fatal: an audit row that fails to write must not undo a save the user has been shown.
        try {
          await PriceChange.create({
            orgId: res.locals.orgId, clientGstin: prev.clientGstin, clientSku: prev.clientSku,
            productLabel: prev.productLabel ?? null, field: k, oldPrice: before, newPrice: after,
            reason: 'manual', changedBy: res.locals.uid,
          })
        } catch (e) { console.error('[price change log] non-fatal:', e) }
      }
    }
    res.json(m)
  } catch (err) {
    console.error('[sku patch]', err)
    res.status(400).json({ error: 'sku_update_failed' })
  }
})

// Confirm a mapping (pending → confirmed); from then on it's a fast lookup.
// Every product of one client on rolls (or back to pouches) — NOICE packs everything from rolls.
router.post('/client/:gstin/rolls', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  if (typeof req.body?.onRolls !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await ClientSkuMapping.updateMany({ orgId: res.locals.orgId, clientGstin: String(req.params.gstin) }, { $set: { onRolls: req.body.onRolls } })
    res.json({ ok: true, matched: r.matchedCount, updated: r.modifiedCount })
  } catch (err) { console.error('[sku rolls]', err); res.status(500).json({ error: 'sku_update_failed' }) }
})

router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const m = await ClientSkuMapping.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId },
    { $set: { status: 'confirmed', confirmedBy: res.locals.uid, confirmedAt: new Date() } },
    { new: true },
  )
  if (!m) return res.status(404).json({ error: 'not_found' })
  await ensureProductConfig(res.locals.orgId, m.get('grainVariety') ?? null, m.get('productionMode'), res.locals.uid)
  await resolveNewSkuFlags(res.locals.orgId, m.get('clientGstin'), m.get('clientSku'), res.locals.uid)
  res.json(m)
})

// Delete a SKU mapping. Blocks with 409 in_use if a job or a live PO draft references this clientSku,
// unless ?force=true. Deleting only removes the auto-mapping; historical jobs keep their snapshot.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const map = await ClientSkuMapping.findOne({ _id: req.params.id, orgId })
    if (!map) return res.status(404).json({ error: 'not_found' })
    const force = req.body?.force === true || req.query.force === 'true'
    const clientSku = map.get('clientSku')
    const [jobs, pos] = await Promise.all([
      ProductionJob.countDocuments({ orgId, clientSku }),
      PoDraft.countDocuments({ orgId, 'lines.clientSku': clientSku, status: { $ne: 'discarded' } }),
    ])
    if (jobs + pos > 0 && !force) return res.status(409).json({ error: 'in_use', refs: { jobs, pos } })
    await ClientSkuMapping.deleteOne({ _id: req.params.id, orgId })
    res.json({ ok: true, deleted: true })
  } catch (err) {
    console.error('[sku-catalog delete]', err)
    res.status(400).json({ error: 'sku_delete_failed' })
  }
})

export default router
