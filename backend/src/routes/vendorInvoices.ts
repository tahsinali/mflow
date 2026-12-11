import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import VendorInvoiceDraft from '../models/VendorInvoiceDraft'
import RawMaterial from '../models/RawMaterial'
import { pdfHash } from '../services/poDedup'
import { parseVendorInvoice } from '../services/vendorInvoiceParse'
import { determineRawMaterialLine, ensureVendor } from '../services/rawMaterialDetermination'
import { recordInwarding } from '../services/rawInwarding'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'quality_manager']
const isInv = (res: any) => INV_ROLES.some(r => hasRole(res, r))
const isRead = (res: any) => READ_ROLES.some(r => hasRole(res, r))

router.post('/upload', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'pdf_required' })
  const force = req.body?.force === true
  const orgId = res.locals.orgId
  try {
    // 1) Identical-file guard (pre-parse — avoids a needless Claude call).
    const contentHash = pdfHash(dataBase64)
    const byHash = await VendorInvoiceDraft.findOne({ orgId, contentHash }).sort({ createdAt: -1 })
    if (byHash && !force) {
      if (byHash.get('status') === 'confirmed') return res.status(409).json({ error: 'invoice_already_confirmed', draftId: String(byHash._id) })
      if (byHash.get('status') === 'review') return res.json(byHash)
    }
    const parsed = await parseVendorInvoice(dataBase64)
    const vendor = await ensureVendor(orgId, parsed.vendorName, parsed.vendorGstin, res.locals.uid)
    const lines = []
    for (const l of parsed.lines) {
      const { rawMaterialId, proposed, isNew } = await determineRawMaterialLine(orgId, l.description)
      lines.push({
        description: l.description, qty: l.qty, unit: l.unit, unitCost: l.unitCost ?? null,
        hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null, batchRef: l.batchRef ?? null,
        rawMaterialId: rawMaterialId ?? null, proposedName: proposed.name,
        proposedVarietyKey: proposed.varietyKey, proposedCategory: proposed.category, isNewMaterial: isNew,
      })
    }
    const draft = await VendorInvoiceDraft.create({
      orgId, contentHash, vendorName: parsed.vendorName, vendorGstin: parsed.vendorGstin,
      vendorId: vendor._id, invoiceNumber: parsed.invoiceNumber,
      date: parsed.date ? new Date(parsed.date) : undefined, lines, createdBy: res.locals.uid,
    })
    res.json(draft)
  } catch (err) {
    console.error('[invoice upload]', err)
    res.status(400).json({ error: 'invoice_parse_failed' })
  }
})

router.get('/', requireAuth, async (_req, res) => {
  if (!isRead(res)) return res.status(403).json({ error: 'forbidden' })
  const drafts = await VendorInvoiceDraft.find({ orgId: res.locals.orgId, status: 'review' }).sort({ createdAt: -1 }).limit(50)
  res.json(drafts)
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!isRead(res)) return res.status(403).json({ error: 'forbidden' })
  const draft = await VendorInvoiceDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json(draft)
})

// Correct one line's material match + cost fields before confirm.
router.patch('/:id/line/:idx', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await VendorInvoiceDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]
    const line = lines[Number(req.params.idx)]
    if (!line) return res.status(404).json({ error: 'line_not_found' })
    const b = req.body ?? {}
    if (b.rawMaterialId !== undefined) line.rawMaterialId = b.rawMaterialId || null
    if (typeof b.proposedName === 'string' && b.proposedName.trim()) line.proposedName = b.proposedName.trim()
    if (typeof b.proposedVarietyKey === 'string' && b.proposedVarietyKey.trim()) line.proposedVarietyKey = b.proposedVarietyKey.trim().toLowerCase()
    if (['grain', 'additive', 'other'].includes(b.proposedCategory)) line.proposedCategory = b.proposedCategory
    if (b.qty !== undefined) { const n = Number(b.qty); if (Number.isFinite(n) && n > 0) line.qty = n }
    if (b.unitCost !== undefined) { if (b.unitCost === null) line.unitCost = null; else { const n = Number(b.unitCost); if (Number.isFinite(n) && n >= 0) line.unitCost = n } }
    if (typeof b.hsn === 'string') line.hsn = b.hsn.trim()
    if (b.gstRate !== undefined) { if (b.gstRate === null) line.gstRate = null; else { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0) line.gstRate = n } }
    if (typeof b.batchRef === 'string') line.batchRef = b.batchRef.trim()
    draft.markModified('lines')
    await draft.save()
    res.json(draft)
  } catch (err) {
    console.error('[invoice line patch]', err)
    res.status(400).json({ error: 'invoice_line_update_failed' })
  }
})

router.post('/:id/discard', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  const draft = await VendorInvoiceDraft.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'review' }, { status: 'discarded' })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json({ ok: true })
})

// Confirm: upsert each line's RawMaterial + price, create a pending-QC (quarantined) lot carrying
// its purchase cost. Idempotent via the status:'review' guard (a confirmed draft can't re-run).
router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const draft = await VendorInvoiceDraft.findOne({ _id: req.params.id, orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]

    // Fix #3 — pre-validation pass: validate all lines before writing anything (all-or-nothing).
    for (const line of lines) {
      if (line.rawMaterialId) {
        // Fix #1 — reviewed rawMaterialId must resolve in-org.
        const exists = await RawMaterial.exists({ _id: line.rawMaterialId, orgId })
        if (!exists) return res.status(400).json({ error: 'raw_material_not_found' })
      } else {
        // Fix #3 — new-material line must have a non-blank varietyKey.
        if (!line.proposedVarietyKey || !String(line.proposedVarietyKey).trim()) {
          return res.status(400).json({ error: 'variety_key_required' })
        }
      }
    }

    // Write loop — only reached after all lines pass validation.
    let lots = 0
    for (const line of lines) {
      const priceSet = { unitCost: line.unitCost ?? undefined, hsn: line.hsn ?? undefined, gstRate: line.gstRate ?? undefined }
      let mat: any
      if (line.rawMaterialId) {
        // Fix #1 — reviewer's explicit rawMaterialId is authoritative: update price on that material only.
        mat = await RawMaterial.findOneAndUpdate(
          { _id: line.rawMaterialId, orgId },
          { $set: priceSet },
          { new: true },
        )
      } else {
        // Fix #2 — new-material upsert: name/category only on insert, never clobber existing identity.
        const vk = String(line.proposedVarietyKey).trim().toLowerCase()
        mat = await RawMaterial.findOneAndUpdate(
          { orgId, varietyKey: vk },
          { $set: priceSet,
            $setOnInsert: { orgId, varietyKey: vk, name: line.proposedName, category: line.proposedCategory, createdBy: res.locals.uid } },
          { upsert: true, new: true },
        )
      }
      // 2) Create the received pending-QC lot (quarantined → no ledger row), carrying unitCost.
      const r = await recordInwarding({
        orgId, createdBy: res.locals.uid, rawMaterialId: String(mat!._id),
        qtyReceived: line.qty, unitCost: line.unitCost ?? undefined,
        vendorId: draft.get('vendorId') ? String(draft.get('vendorId')) : undefined,
        supplierBatchRef: line.batchRef || undefined, qc: { result: 'hold' },
      })
      line.lotId = r.lotId
      lots++
    }
    draft.set('status', 'confirmed')
    draft.markModified('lines')
    await draft.save()
    res.json({ ok: true, materials: lines.length, lots })
  } catch (err) {
    console.error('[invoice confirm]', err)
    res.status(400).json({ error: 'invoice_confirm_failed' })
  }
})

export default router
