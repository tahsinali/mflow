import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import PackingInvoiceDraft, { PACKING_CATEGORIES } from '../models/PackingInvoiceDraft'
import PackingMaterial from '../models/PackingMaterial'
import MaterialLedger from '../models/MaterialLedger'
import { pdfHash } from '../services/poDedup'
import { parseVendorInvoice } from '../services/vendorInvoiceParse'
import { determinePackingLine } from '../services/packingMaterialDetermination'
import { ensureVendor } from '../services/rawMaterialDetermination'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'quality_manager']
const isInv = (res: any) => INV_ROLES.some(r => hasRole(res, r))
const isRead = (res: any) => READ_ROLES.some(r => hasRole(res, r))

// Upload + parse a packing-material vendor invoice PDF → review draft. Reuses the generic invoice
// parser; matching is to PackingMaterial.
router.post('/upload', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'pdf_required' })
  const force = req.body?.force === true
  const orgId = res.locals.orgId
  try {
    const contentHash = pdfHash(dataBase64)
    const byHash = await PackingInvoiceDraft.findOne({ orgId, contentHash }).sort({ createdAt: -1 })
    if (byHash && !force) {
      if (byHash.get('status') === 'confirmed') return res.status(409).json({ error: 'invoice_already_confirmed', draftId: String(byHash._id) })
      if (byHash.get('status') === 'review') return res.json(byHash)
    }
    const parsed = await parseVendorInvoice(dataBase64)
    const vendor = await ensureVendor(orgId, parsed.vendorName, parsed.vendorGstin, res.locals.uid)
    const lines = []
    for (const l of parsed.lines) {
      const { materialId, proposed, isNew } = await determinePackingLine(orgId, l.description)
      lines.push({
        description: l.description, qty: l.qty, unit: l.unit, unitCost: l.unitCost ?? null,
        hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null, batchRef: l.batchRef ?? null,
        materialId: materialId ?? null, proposedName: proposed.name,
        proposedCategory: proposed.category, proposedSize: proposed.size, isNewMaterial: isNew,
      })
    }
    const draft = await PackingInvoiceDraft.create({
      orgId, contentHash, vendorName: parsed.vendorName, vendorGstin: parsed.vendorGstin,
      vendorId: vendor._id, invoiceNumber: parsed.invoiceNumber,
      date: parsed.date ? new Date(parsed.date) : undefined, lines, createdBy: res.locals.uid,
    })
    res.json(draft)
  } catch (err) {
    console.error('[packing invoice upload]', err)
    res.status(400).json({ error: 'invoice_parse_failed' })
  }
})

router.get('/', requireAuth, async (_req, res) => {
  if (!isRead(res)) return res.status(403).json({ error: 'forbidden' })
  const drafts = await PackingInvoiceDraft.find({ orgId: res.locals.orgId, status: 'review' }).sort({ createdAt: -1 }).limit(50)
  res.json(drafts)
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!isRead(res)) return res.status(403).json({ error: 'forbidden' })
  const draft = await PackingInvoiceDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json(draft)
})

// Correct one line's material match + cost fields before confirm.
router.patch('/:id/line/:idx', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PackingInvoiceDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]
    const line = lines[Number(req.params.idx)]
    if (!line) return res.status(404).json({ error: 'line_not_found' })
    const b = req.body ?? {}
    if (b.materialId !== undefined) line.materialId = b.materialId || null
    if (typeof b.proposedName === 'string' && b.proposedName.trim()) line.proposedName = b.proposedName.trim()
    if (PACKING_CATEGORIES.includes(b.proposedCategory)) line.proposedCategory = b.proposedCategory
    if (typeof b.proposedSize === 'string') line.proposedSize = b.proposedSize.trim() || null
    if (b.qty !== undefined) { const n = Number(b.qty); if (Number.isFinite(n) && n > 0) line.qty = n }
    if (b.unitCost !== undefined) { if (b.unitCost === null) line.unitCost = null; else { const n = Number(b.unitCost); if (Number.isFinite(n) && n >= 0) line.unitCost = n } }
    if (typeof b.hsn === 'string') line.hsn = b.hsn.trim()
    if (b.gstRate !== undefined) { if (b.gstRate === null) line.gstRate = null; else { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0) line.gstRate = n } }
    if (typeof b.batchRef === 'string') line.batchRef = b.batchRef.trim()
    draft.markModified('lines')
    await draft.save()
    res.json(draft)
  } catch (err) {
    console.error('[packing invoice line patch]', err)
    res.status(400).json({ error: 'invoice_line_update_failed' })
  }
})

router.post('/:id/discard', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  const draft = await PackingInvoiceDraft.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'review' }, { status: 'discarded' })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json({ ok: true })
})

// Confirm: upsert each line's PackingMaterial + price, then write a MaterialLedger receipt (on-hand
// goes up immediately — packing has no QC quarantine). All-or-nothing validation, idempotent via the
// status:'review' guard.
router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const draft = await PackingInvoiceDraft.findOne({ _id: req.params.id, orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]

    // Pre-validate everything before writing (all-or-nothing).
    for (const line of lines) {
      if (line.materialId) {
        if (!(await PackingMaterial.exists({ _id: line.materialId, orgId }))) {
          return res.status(400).json({ error: 'material_not_found' })
        }
      } else if (!line.proposedName || !String(line.proposedName).trim()) {
        return res.status(400).json({ error: 'name_required' })
      }
    }

    let receipts = 0
    for (const line of lines) {
      // PackingMaterial carries only standard unitCost (no hsn/gstRate fields); update it when present.
      const priceSet = line.unitCost != null && Number(line.unitCost) >= 0 ? { unitCost: Number(line.unitCost) } : {}
      let mat: any
      if (line.materialId) {
        mat = await PackingMaterial.findOneAndUpdate({ _id: line.materialId, orgId }, { $set: priceSet }, { new: true })
      } else {
        // New material: create as a manually-tracked packing item (invoice receipts are manual stock).
        mat = await PackingMaterial.create({
          orgId, name: String(line.proposedName).trim(), category: line.proposedCategory || 'consumable',
          size: line.proposedSize || undefined, tracking: 'manual',
          unitCost: line.unitCost != null && Number(line.unitCost) >= 0 ? Number(line.unitCost) : undefined,
          createdBy: res.locals.uid,
        })
      }
      await MaterialLedger.create({
        orgId, materialId: mat!._id, delta: line.qty, reason: 'receipt',
        unitCost: line.unitCost != null && Number(line.unitCost) > 0 ? Number(line.unitCost) : undefined,
        note: `Invoice ${draft.get('invoiceNumber') ?? ''}${line.batchRef ? ` · batch ${line.batchRef}` : ''}`.trim(),
        createdBy: res.locals.uid,
      })
      receipts++
    }
    draft.set('status', 'confirmed')
    await draft.save()
    res.json({ ok: true, receipts })
  } catch (err) {
    console.error('[packing invoice confirm]', err)
    res.status(400).json({ error: 'invoice_confirm_failed' })
  }
})

export default router
