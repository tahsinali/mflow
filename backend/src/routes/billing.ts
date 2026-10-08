import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasRole } from '../middleware/auth'
import GrnReceipt from '../models/GrnReceipt'
import Challan from '../models/Challan'
import GrnDocument from '../models/GrnDocument'
import { normGrnDate } from '../services/grnParse'
import { buildBillingRegister } from '../services/billingRegister'
import { candidateChallans, resolveMismatchFlags, isPlaceholderInvoiceNo } from '../services/invoiceAttribution'

// B2B Billing register (spec 2026-10-08-b2b-billing-grn-source-of-truth.md; GRN-first rows replaced the
// challan-first rows of 2026-09-15-b2b-billing-register-design.md). plant_manager ONLY — it is all ₹,
// matching the rupee redaction on /challans/grn-overview and the Channel Sales gate.
const router = Router()
const canView = (res: any) => hasRole(res, 'plant_manager')
const isId = (s: unknown): s is string => typeof s === 'string' && mongoose.Types.ObjectId.isValid(s)

// Invoice rows (GRN and/or dispatch) dated in [from, to) by invoice date → GRN date → dispatch date, plus GRN lines
// with no readable date at all. Filtering and totals are client-side — a month is a few hundred rows at most.
router.get('/register', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const from = new Date(String(req.query.from ?? ''))
  const to = new Date(String(req.query.to ?? ''))
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || from >= to) return res.status(400).json({ error: 'bad_range' })
  try {
    res.json(await buildBillingRegister(res.locals.orgId, from, to))
  } catch (err) {
    console.error('[billing register]', err)
    res.status(500).json({ error: 'register_failed' })
  }
})

// Date a GRN line that carried neither an invoice date nor a GRN date (spec 2026-10-08 §5). Body:
//   { grnDocId, lineIdx, date: 'YYYY-MM-DD' }. Atomic on the line still being undated — a second click, or a line
//   dated meanwhile, gets 409 stale instead of a silent overwrite.
router.post('/grn-line-date', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const idx = Number(b.lineIdx)
  const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? normGrnDate(b.date) : null
  if (!isId(b.grnDocId) || !Number.isInteger(idx) || idx < 0 || idx > 500 || !date) return res.status(400).json({ error: 'bad_request' })
  try {
    // The "still undated" condition is an $expr on the indexed element: a dotted `lines.N.invoiceDate: null` filter
    // ALSO matches through every array element (none has a field "N" → missing → null), so it would always pass and
    // turn this into a blind overwrite.
    const r = await GrnDocument.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(b.grnDocId), orgId: res.locals.orgId,
        $expr: { $and: [{ $gt: [{ $size: '$lines' }, idx] }, { $eq: [{ $ifNull: [{ $let: { vars: { l: { $arrayElemAt: ['$lines', idx] } }, in: '$$l.invoiceDate' } }, null] }, null] }] } },
      { $set: { [`lines.${idx}.invoiceDate`]: date, [`lines.${idx}.dateSetBy`]: res.locals.uid, updatedAt: new Date() } },
    )
    if (!r.modifiedCount) return res.status(409).json({ error: 'stale' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[billing grn-line-date]', err)
    res.status(500).json({ error: 'line_date_failed' })
  }
})

// Human resolution of a GRN that couldn't be pinned to an invoice (spec §4). Body:
//   { grnReceiptId, fileHash, challanIds: [1..n dispatches of the GRN's PO this GRN receipts],
//     useGrnInvoiceNo?: { challanId, invoiceNo, expectedInvoiceNo } }
// Pinning alone never changes a challan. `useGrnInvoiceNo` is the explicit, confirmed override: set ONE of the
// pinned challans' invoice number to a number printed on this GRN, audited via invoiceNoSource='grn' +
// invoiceNoSetBy. `expectedInvoiceNo` is what the operator was looking at (null = pending); if the challan
// moved on since, 409 stale — never a blind overwrite.
router.post('/grn-attribution', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const b = req.body ?? {}
  const fileHash = typeof b.fileHash === 'string' ? b.fileHash : ''
  const challanIds = Array.isArray(b.challanIds) ? [...new Set(b.challanIds as unknown[])] : []
  const override = b.useGrnInvoiceNo && typeof b.useGrnInvoiceNo === 'object' ? b.useGrnInvoiceNo : null
  if (!fileHash || !isId(b.grnReceiptId) || !challanIds.length || challanIds.length > 50 || !challanIds.every(isId)) return res.status(400).json({ error: 'bad_request' })
  if (override && (!isId(override.challanId) || !challanIds.includes(override.challanId) || typeof override.invoiceNo !== 'string')) return res.status(400).json({ error: 'bad_request' })
  try {
    const doc = await GrnReceipt.findOne({ _id: b.grnReceiptId, orgId })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    const upload = (doc.get('grns') as any[]).find(g => g.fileHash === fileHash)
    if (!upload) return res.status(404).json({ error: 'not_found' })
    const poNumber = doc.get('poNumber') as string, clientGstin = doc.get('clientGstin') as string
    const cands = new Set((await candidateChallans(orgId, poNumber, clientGstin)).map(c => c.challanId))
    if (!challanIds.every(id => cands.has(id as string))) return res.status(400).json({ error: 'challan_not_on_po' })

    if (override) {
      const to = ((upload.parsedInvoiceNos ?? []) as string[]).find(n => n === override.invoiceNo)
      if (!to) return res.status(400).json({ error: 'not_on_grn' })   // only a number actually printed on this GRN
      const ch = await Challan.findOne({ _id: override.challanId, orgId }).select('externalInvoiceNo').lean() as any
      const current: string | null = ch?.externalInvoiceNo ?? null
      const expected = typeof override.expectedInvoiceNo === 'string' ? override.expectedInvoiceNo : null
      // The page shows a placeholder as null; compare like-for-like so a blank/GRNDISP challan isn't "stale".
      if (expected !== (isPlaceholderInvoiceNo(current) ? null : current)) return res.status(409).json({ error: 'stale' })
      if (await Challan.exists({ orgId, _id: { $ne: override.challanId }, externalInvoiceNo: to })) return res.status(409).json({ error: 'duplicate_invoice_no' })
      const updated = await Challan.findOneAndUpdate(
        { _id: override.challanId, orgId, externalInvoiceNo: current == null ? { $in: [null, ''] } : current },
        { $set: { externalInvoiceNo: to, invoiceNoSource: 'grn', invoiceNoFromGrnAt: new Date(), invoiceNoSetBy: res.locals.uid } },
      ).select('_id').lean()
      if (!updated) return res.status(409).json({ error: 'stale' })
    }

    upload.challanIds = challanIds.map(id => new mongoose.Types.ObjectId(id as string))
    upload.matchedBy = 'manual'
    upload.attributionNote = null
    doc.markModified('grns')
    await doc.save()
    await resolveMismatchFlags(orgId, fileHash, res.locals.uid)
    res.json({ ok: true })
  } catch (err) {
    console.error('[billing grn-attribution]', err)
    res.status(500).json({ error: 'attribution_failed' })
  }
})

export default router
