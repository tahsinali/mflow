import { attachNotes } from '../services/billingNotes'
import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasRole } from '../middleware/auth'
import GrnReceipt from '../models/GrnReceipt'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import GrnDocument from '../models/GrnDocument'
import GrnParseCache from '../models/GrnParseCache'
import ImportedInvoice from '../models/ImportedInvoice'
import { normGrnDate, looseInvoiceKey } from '../services/grnParse'
import { fileGrnDocument, normGstin, parsedFromCache } from '../services/grnDocument'
import { commitGrn } from '../services/grnReceipt'
import { resolvePoForClient, poNumbersMatch } from '../services/grnMatch'
import { parseInvoiceSheet, buildPlan, commitPlan, settledTolerance, IMPORT_UID, type Decisions } from '../services/invoiceSheetImport'
import AccountEntry from '../models/AccountEntry'
import InvoicePdfParseCache from '../models/InvoicePdfParseCache'
import Organization from '../models/Organization'
import { parseOurInvoicePdf, pdfIssue, toSheetRow, type ParsedOurInvoice } from '../services/invoicePdfImport'
import { pdfHash } from '../services/poDedup'
import { buildBillingRegister } from '../services/billingRegister'
import { invoiceHsnRows, sheetInvoiceQuantities } from '../services/invoiceHsn'
import { attachPayments } from '../services/payments'
import { candidateChallans, resolveMismatchFlags, isPlaceholderInvoiceNo } from '../services/invoiceAttribution'
import { isOrgStorageFileUrl } from '../services/photos'

// B2B Billing register (spec 2026-10-08-b2b-billing-grn-source-of-truth.md; GRN-first rows replaced the
// challan-first rows of 2026-09-15-b2b-billing-register-design.md). Changes are plant_manager ONLY; the
// accountant (and the CA's auditor login, which reads as accountant) may view it (Shobhit, 2026-11-05).
const router = Router()
const canView = (res: any) => hasRole(res, 'plant_manager') || hasRole(res, 'accountant')
const canEdit = (res: any) => hasRole(res, 'plant_manager')
const isId = (s: unknown): s is string => typeof s === 'string' && mongoose.Types.ObjectId.isValid(s)

// Invoice rows (GRN and/or dispatch) dated in [from, to) by invoice date → dispatch date → GRN date, plus GRN lines
// with no readable date at all. Filtering and totals are client-side — a month is a few hundred rows at most.
router.get('/register', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const from = new Date(String(req.query.from ?? ''))
  const to = new Date(String(req.query.to ?? ''))
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || from >= to) return res.status(400).json({ error: 'bad_range' })
  try {
    const out = await buildBillingRegister(res.locals.orgId, from, to)
    await attachPayments(res.locals.orgId, out.rows)   // Paid / Gap / payment status per invoice (B2B payments spec)
    await attachNotes(res.locals.orgId, out.rows)      // debit notes received / credit notes issued per invoice
    res.json(out)
  } catch (err) {
    console.error('[billing register]', err)
    res.status(500).json({ error: 'register_failed' })
  }
})

// Date a GRN line that carried neither an invoice date nor a GRN date (spec 2026-10-08 §5). Body:
//   { grnDocId, lineIdx, date: 'YYYY-MM-DD' }. Atomic on the line still being undated — a second click, or a line
//   dated meanwhile, gets 409 stale instead of a silent overwrite.
// Date a whole undated GRN (its GRN date), when it should stay its own row rather than join an invoice. Only fills an
// empty date — never overwrites one.
router.post('/grn-date', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? normGrnDate(b.date) : null
  if (!isId(b.grnDocId) || !date) return res.status(400).json({ error: 'bad_request' })
  try {
    const r = await GrnDocument.updateOne({ _id: b.grnDocId, orgId: res.locals.orgId, grnDate: null }, { $set: { grnDate: date, grnDateSetBy: res.locals.uid } })
    if (!r.modifiedCount) return res.status(409).json({ error: 'stale' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[billing grn-date]', err)
    res.status(500).json({ error: 'grn_date_failed' })
  }
})

router.post('/grn-line-date', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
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
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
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

// "Upload GRN" on an invoice row (specs 2026-10-18-b2b-billing-upload-grn-flat-rows.md, …-imported-invoices-from-sheet.md).
// The file was parsed by POST /grn/resolve (cached by fileHash); this attaches it to the row's invoice — its MFlow
// dispatch(es) OR its imported (sheet) invoice(s), exactly one of:
//   { fileHash, challanIds | importedInvoiceIds, confirm?: true, pinMode?: 'move' | 'add' }
// Without `confirm`, a GRN that prints a different PO / invoice / client than the row answers needsConfirm with the
// differences and writes nothing — the person decides (warn, allow). A GRN already in MFlow (same file or same GRN
// number) is not refused: it gets attached, and gains the uploaded file if it had none (GRNs filed from email carry no
// viewable copy). If it's already attached elsewhere, `pinMode` must say whether to move it here or attach it to both.
// Attach one parsed GRN (by fileHash, from /grn/resolve's cache or already in MFlow) to an invoice row. Shared by the
// single upload and the multi-PO split upload. Body: { fileHash, challanIds | importedInvoiceIds, confirm?, pinMode? }.
type Reply = { status: number; body: any }
const reply = (status: number, body: any): Reply => ({ status, body })
async function attachGrn(orgId: string, by: { uid: string; name: string | null }, b: any): Promise<Reply> {
  const fileHash = typeof b.fileHash === 'string' && /^[a-f0-9]{16,128}$/i.test(b.fileHash) ? b.fileHash : ''
  const idList = (v: unknown) => Array.isArray(v) ? [...new Set(v as unknown[])] : []
  const challanIds = idList(b.challanIds), importIds = idList(b.importedInvoiceIds)
  const confirm = b.confirm === true
  const pinMode: 'move' | 'add' | null = b.pinMode === 'move' || b.pinMode === 'add' ? b.pinMode : null
  const targetIds = challanIds.length ? challanIds : importIds
  if (!fileHash || (challanIds.length > 0) === (importIds.length > 0) || targetIds.length > 20 || !targetIds.every(isId)) return reply(400, { error: 'bad_request' })
  const kind: 'challan' | 'imported' = challanIds.length ? 'challan' : 'imported'
  try {
    // The row: what the GRN is compared with and attached to.
    let gstin: string, clientName: string | null, rowPos: string[], rowInvoiceNos: string[]
    if (kind === 'challan') {
      const chs = await Challan.find({ orgId, _id: { $in: challanIds }, status: { $in: DISPATCHED_STATUSES } })
        .select('clientGstin clientName poNumbers externalInvoiceNo').lean() as any[]
      if (chs.length !== challanIds.length) return reply(400, { error: 'challan_not_found' })
      gstin = chs[0].clientGstin; clientName = chs[0].clientName ?? null
      if (chs.some(c => c.clientGstin !== gstin)) return reply(400, { error: 'mixed_clients' })
      rowPos = [...new Set<string>(chs.flatMap(c => c.poNumbers ?? []))]
      rowInvoiceNos = chs.map(c => c.externalInvoiceNo).filter(Boolean)
    } else {
      const imps = await ImportedInvoice.find({ orgId, _id: { $in: importIds } }).select('clientGstin clientName poNumber invoiceNo').lean() as any[]
      if (imps.length !== importIds.length) return reply(400, { error: 'invoice_not_found' })
      gstin = imps[0].clientGstin; clientName = imps[0].clientName ?? null
      if (imps.some(i => i.clientGstin !== gstin)) return reply(400, { error: 'mixed_clients' })
      rowPos = [...new Set<string>(imps.map(i => i.poNumber).filter(Boolean))]
      rowInvoiceNos = imps.map(i => i.invoiceNo)
    }

    const cached = await GrnParseCache.findOne({ orgId, fileHash }).lean() as any
    const parsed = cached ? parsedFromCache(cached) : null
    const docSel = '_id challanIds importedInvoiceIds fileUrl grnNumber parsedPoNumber clientGstin lines.invoiceNo lines.clientSku lines.qty source sourceEmailId uploadedByName removedAt'
    let existing = await GrnDocument.findOne({ orgId, fileHash }).select(docSel).lean() as any
    const grnNumber = parsed?.grnNumber?.trim() || null
    if (!existing && grnNumber) {
      const gstins = [...new Set([gstin, normGstin(parsed!.client?.gstin)].filter(Boolean))]
      existing = await GrnDocument.findOne({ orgId, clientGstin: { $in: gstins }, grnNumber }).select(docSel).lean() as any
    }
    if (!existing && !parsed) return reply(410, { error: 'parse_expired' })

    // What the GRN prints vs the row. Invoice numbers compare loosely (MS1233 ≡ MS001233 ≡ MS1233_F) — same client.
    const printedPo: string | null = parsed?.poNumber ?? existing?.parsedPoNumber ?? null
    const printedInv = [...new Set<string>(parsed
      ? [...(parsed.invoiceNos ?? []), ...(parsed.lines ?? []).map((l: any) => l.invoiceNo)].filter(Boolean)
      : (existing.lines ?? []).map((l: any) => l.invoiceNo).filter(Boolean))]
    const printedGstin = normGstin(parsed?.client?.gstin) ?? existing?.clientGstin ?? null
    const looseSet = (ns: string[]) => new Set(ns.flatMap(n => [n, ...String(n).split(/[\s,;|&]+/)]).map(looseInvoiceKey).filter(k => /\d/.test(k)))
    const rowKeys = looseSet(rowInvoiceNos)
    const poOk = (p: string) => rowPos.some(r => poNumbersMatch(r, p) || poNumbersMatch(r.replace(/^PO-?/i, ''), p.replace(/^PO-?/i, '')))
    const warnings: string[] = []
    if (printedPo && rowPos.length && !poOk(printedPo)) warnings.push('po_mismatch')
    if (printedInv.length && rowKeys.size && ![...looseSet(printedInv)].some(k => rowKeys.has(k))) warnings.push('invoice_mismatch')
    if (printedGstin && printedGstin !== gstin) warnings.push('client_mismatch')

    const ids = new Set(targetIds.map(String))
    const pinnedChallans = ((existing?.challanIds ?? []) as any[]).map(String)
    const pinnedImports = ((existing?.importedInvoiceIds ?? []) as any[]).map(String)
    const elsewhereC = pinnedChallans.filter(id => kind !== 'challan' || !ids.has(id))
    const elsewhereI = pinnedImports.filter(id => kind !== 'imported' || !ids.has(id))
    let attachedTo: string[] = []
    if (elsewhereC.length || elsewhereI.length) {
      attachedTo = [
        ...((await Challan.find({ orgId, _id: { $in: elsewhereC } }).select('externalInvoiceNo').lean()) as any[]).map(c => c.externalInvoiceNo || 'a dispatch with no invoice no.'),
        ...((await ImportedInvoice.find({ orgId, _id: { $in: elsewhereI } }).select('invoiceNo').lean()) as any[]).map(i => i.invoiceNo),
      ]
    }
    const elsewhere = elsewhereC.length + elsewhereI.length > 0
    if ((warnings.length && !confirm) || (elsewhere && !pinMode)) {
      return reply(200, {
        needsConfirm: true, warnings, attachedTo,
        printed: { poNumber: printedPo, invoiceNos: printedInv, grnNumber: grnNumber ?? existing?.grnNumber ?? null, gstin: printedGstin },
        row: { poNumbers: rowPos, invoiceNos: rowInvoiceNos, gstin },
        alreadyInMflow: !!existing,
      })
    }

    // A dispatch row's PO: the one the GRN names, else the row's first — if MFlow knows it. Sheet invoices predate
    // MFlow's POs/dispatches, so they file billing-only.
    const rowPo = (printedPo && rowPos.find(p => poNumbersMatch(p, printedPo))) || rowPos[0] || null
    const po = kind === 'challan' && rowPo ? await resolvePoForClient(orgId, gstin, rowPo) : null

    let docId: string
    if (existing) docId = String(existing._id)
    else {
      const r = await fileGrnDocument({
        orgId, parsed: parsed!, fileHash, fileUrl: cached.fileUrl ?? null, source: 'upload',
        uploadedBy: by.uid, uploadedByName: by.name,
        poNumber: po, fallbackGstin: gstin, fallbackClientName: clientName,
      })
      if (r.ok) docId = r.id
      else if (r.error === 'duplicate') {
        const d = await GrnDocument.findOne({ orgId, fileHash }).select('_id').lean() as any   // lost a race
        if (!d) return reply(409, { error: 'stale' })
        docId = String(d._id)
      } else return reply(400, { error: r.error })
    }
    const oid = (xs: string[]) => xs.map(id => new mongoose.Types.ObjectId(id))
    const set: Record<string, unknown> = pinMode === 'add'
      ? kind === 'challan' ? { challanIds: oid([...new Set([...pinnedChallans, ...ids])]) } : { importedInvoiceIds: oid([...new Set([...pinnedImports, ...ids])]) }
      : { challanIds: kind === 'challan' ? oid([...ids]) : [], importedInvoiceIds: kind === 'imported' ? oid([...ids]) : [] }
    const fileAdded = !!existing && !existing.fileUrl && !!cached?.fileUrl
    if (fileAdded) set.fileUrl = cached.fileUrl
    // A person uploading a GRN that was removed earlier (as a duplicate) brings it back.
    const restored = !!existing?.removedAt
    if (restored) Object.assign(set, { removedAt: null, removedBy: null, removedByName: null, removeReason: null })
    await GrnDocument.updateOne({ _id: docId, orgId }, { $set: set })
    const pins = pinMode === 'add' && kind === 'challan' ? [...new Set([...pinnedChallans, ...ids])] : [...ids]

    // Reconciliation side (GrnReceipt) — dispatch rows only, best effort: billing is already right. Commit a new upload
    // against a known PO, then pin the receipt's upload to the same dispatches so the Dispatcher's view agrees.
    let reconciled: 'committed' | 'pinned' | 'billing_only' = 'billing_only'
    if (kind === 'challan') try {
      let receipt = await GrnReceipt.findOne({ orgId, 'grns.fileHash': fileHash })
      // A GRN already in MFlow that was never filed against its PO (an email GRN that needed manual filing) is filed
      // from its own lines.
      if (!receipt && po && (cached || existing)) {
        const r = await commitGrn(orgId, po, gstin, cached ? {
          uploadedBy: by.uid, uploadedByName: by.name,
          fileHash, fileUrl: cached.fileUrl ?? null, parsedPoNumber: cached.parsedPoNumber ?? null, grnNumber: cached.grnNumber ?? null,
          parsedInvoiceNos: cached.parsedInvoiceNos ?? [], parsedLines: cached.parsedLines ?? [],
        } : {
          uploadedBy: by.uid, uploadedByName: by.name, fileHash, fileUrl: existing.fileUrl ?? null, parsedPoNumber: existing.parsedPoNumber ?? null, grnNumber: existing.grnNumber ?? null,
          parsedInvoiceNos: [...new Set<string>((existing.lines ?? []).map((l: any) => l.invoiceNo).filter(Boolean))],
          parsedLines: (existing.lines ?? []).map((l: any) => ({ clientSku: l.clientSku, receivedQty: Number(l.qty) || 0 })),
          ...(existing.source === 'inbound_email' ? { source: 'inbound_email' as const, sourceEmailId: existing.sourceEmailId ?? undefined } : {}),
        })
        if (r.ok) { receipt = await GrnReceipt.findOne({ _id: r.receiptId, orgId }); reconciled = 'committed' }
      }
      if (receipt) {
        const onPo = new Set((await candidateChallans(orgId, receipt.get('poNumber'), receipt.get('clientGstin'))).map(c => c.challanId))
        const upload = (receipt.get('grns') as any[]).find(g => g.fileHash === fileHash)
        const receiptPins = pins.filter(id => onPo.has(id))
        if (upload && receiptPins.length) {
          upload.challanIds = receiptPins.map(id => new mongoose.Types.ObjectId(id))
          upload.matchedBy = 'manual'
          upload.attributionNote = null
          receipt.markModified('grns')
          await receipt.save()
          if (reconciled === 'billing_only') reconciled = 'pinned'
        }
      }
    } catch (e) { console.error('[billing attach-grn receipt]', e) }
    await resolveMismatchFlags(orgId, fileHash, by.uid)
    if (cached) await GrnParseCache.deleteOne({ orgId, fileHash })
    return reply(200, { ok: true, alreadyInMflow: !!existing, fileAdded, restored, reconciled })
  } catch (err) {
    console.error('[billing attach-grn]', err)
    return reply(500, { error: 'attach_failed' })
  }
}

router.post('/attach-grn', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const r = await attachGrn(res.locals.orgId, { uid: res.locals.uid, name: res.locals.displayName ?? null }, req.body ?? {})
  res.status(r.status).json(r.body)
})

// A consolidated Excel GRN report covering several POs (Hyperpure/Blinkit), uploaded once from any row: /grn/resolve
// returns one cached part per PO (`split`). The plan proposes, for each part, the invoice row it belongs to — the
// client's dispatches and sheet invoices on that PO (the Excel carries no GSTIN, so the uploading row's client) — and
// the commit attaches each part through the same attachGrn as a single upload. Body: { clientGstin, fileHashes }.
const isHash = (h: unknown): h is string => typeof h === 'string' && /^[a-f0-9]{16,128}$/i.test(h)
const samePoNo = (a: string, b: string) => poNumbersMatch(a, b) || poNumbersMatch(a.replace(/^PO-?/i, ''), b.replace(/^PO-?/i, ''))
type SplitTarget = { kind: 'challan' | 'imported'; ids: string[]; invoiceNo: string | null; date: string | null }
async function splitTargets(orgId: string, clientGstin: string, po: string): Promise<SplitTarget[]> {
  const day = (d: unknown) => d ? new Date(new Date(d as any).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : null
  const chs = (await Challan.find({ orgId, clientGstin, status: { $in: DISPATCHED_STATUSES } })
    .select('poNumbers externalInvoiceNo dispatchedAt').sort({ dispatchedAt: 1 }).lean() as any[])
    .filter(c => (c.poNumbers ?? []).some((p: string) => samePoNo(p, po)))
  // One row per invoice: a multi-challan invoice is one target (the register merges them the same way).
  const byInv = new Map<string, SplitTarget>()
  for (const c of chs) {
    const key = c.externalInvoiceNo ? `i:${looseInvoiceKey(c.externalInvoiceNo)}` : `c:${c._id}`
    const t = byInv.get(key)
    if (t) t.ids.push(String(c._id))
    else byInv.set(key, { kind: 'challan', ids: [String(c._id)], invoiceNo: c.externalInvoiceNo ?? null, date: day(c.dispatchedAt) })
  }
  const imps = (await ImportedInvoice.find({ orgId, clientGstin, removedAt: null }).select('poNumber invoiceNo invoiceDate dispatchDate').lean() as any[])
    .filter(i => i.poNumber && samePoNo(i.poNumber, po))
  return [...byInv.values(), ...imps.map(i => ({ kind: 'imported' as const, ids: [String(i._id)], invoiceNo: i.invoiceNo, date: i.dispatchDate ?? i.invoiceDate ?? null }))]
}

router.post('/grn-split-plan', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const clientGstin = normGstin(req.body?.clientGstin)
  const hashes = Array.isArray(req.body?.fileHashes) ? [...new Set(req.body.fileHashes as unknown[])] : []
  if (!clientGstin || !hashes.length || hashes.length > 20 || !hashes.every(isHash)) return res.status(400).json({ error: 'bad_request' })
  try {
    const parts = []
    for (const fileHash of hashes) {
      const cached = await GrnParseCache.findOne({ orgId, fileHash }).select('parsedPoNumber parsedLines').lean() as any
      if (!cached?.parsedPoNumber) return res.status(410).json({ error: 'parse_expired' })
      const po: string = cached.parsedPoNumber
      const targets = await splitTargets(orgId, clientGstin, po)
      // Already attached (by a person, or the email's receipt pinned it to a dispatch)? Propose the same row.
      const doc = await GrnDocument.findOne({ orgId, fileHash }).select('challanIds importedInvoiceIds').lean() as any
      const receipt = doc ? null : await GrnReceipt.findOne({ orgId, 'grns.fileHash': fileHash }).select('grns.fileHash grns.challanIds').lean() as any
      const pinned = [
        ...((doc?.challanIds ?? []) as any[]), ...((doc?.importedInvoiceIds ?? []) as any[]),
        ...(((receipt?.grns ?? []) as any[]).find(g => g.fileHash === fileHash)?.challanIds ?? []),
      ].map(String)
      const pick = targets.find(t => t.ids.some(id => pinned.includes(id))) ?? (targets.length === 1 ? targets[0] : null)
      parts.push({
        fileHash, poNumber: po, units: (cached.parsedLines ?? []).reduce((n: number, l: any) => n + (Number(l.receivedQty) || 0), 0),
        lines: (cached.parsedLines ?? []).length, alreadyInMflow: !!doc, targets, suggested: pick ? targets.indexOf(pick) : null,
      })
    }
    res.json({ parts })
  } catch (err) {
    console.error('[billing grn-split-plan]', err)
    res.status(500).json({ error: 'plan_failed' })
  }
})

// Body: { clientGstin, parts: [{ fileHash, challanIds | importedInvoiceIds }] } — a part with neither is kept as a GRN
// on its own row (no invoice row for that PO yet; attach it later from the invoice's Upload GRN).
router.post('/attach-grn-split', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const by = { uid: res.locals.uid, name: res.locals.displayName ?? null }
  const clientGstin = normGstin(req.body?.clientGstin)
  const parts = Array.isArray(req.body?.parts) ? req.body.parts as any[] : []
  if (!clientGstin || !parts.length || parts.length > 20 || !parts.every(p => isHash(p?.fileHash))) return res.status(400).json({ error: 'bad_request' })
  type Result = { fileHash: string; poNumber: string | null; outcome: 'attached' | 'kept' | 'filed' | 'error'; error?: string }
  // Each part is a different PO (own GrnDocument / GrnReceipt), so they run a few at a time — one after another took
  // ~24s per PO in prod and a 4-PO report outran Hosting's 60s proxy cap.
  const one = async (p: any): Promise<Result> => {
    const fileHash: string = p.fileHash
    const cached = await GrnParseCache.findOne({ orgId, fileHash }).lean() as any
    const poNumber = cached?.parsedPoNumber ?? null
    const hasTarget = (Array.isArray(p.challanIds) && p.challanIds.length) || (Array.isArray(p.importedInvoiceIds) && p.importedInvoiceIds.length)
    try {
      if (hasTarget) {
        // The person picked this row for this PO in the plan — that is the confirmation; move it off any other row.
        const r = await attachGrn(orgId, by, { fileHash, challanIds: p.challanIds, importedInvoiceIds: p.importedInvoiceIds, confirm: true, pinMode: 'move' })
        return (r.status === 200 && r.body.ok ? { fileHash, poNumber, outcome: 'attached' } : { fileHash, poNumber, outcome: 'error', error: r.body.error ?? 'attach_failed' })
      } else if (await GrnDocument.exists({ orgId, fileHash })) {
        return ({ fileHash, poNumber, outcome: 'kept' })
      } else if (!cached) {
        return ({ fileHash, poNumber, outcome: 'error', error: 'parse_expired' })
      } else {
        const po = poNumber ? await resolvePoForClient(orgId, clientGstin, poNumber) : null
        // The report carries no dates: date it the day it was uploaded (as the email path does), so it shows as a row.
        const parsed = parsedFromCache(cached)
        if (!parsed.grnDate && !parsed.lines.some(l => l.invoiceDate)) parsed.grnDate = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
        const r = await fileGrnDocument({ orgId, parsed, fileHash, fileUrl: cached.fileUrl ?? null, source: 'upload',
          uploadedBy: by.uid, uploadedByName: by.name, poNumber: po, fallbackGstin: clientGstin })
        if (r.ok) await GrnParseCache.deleteOne({ orgId, fileHash })
        return (r.ok || r.error === 'duplicate' ? { fileHash, poNumber, outcome: r.ok ? 'filed' : 'kept' } : { fileHash, poNumber, outcome: 'error', error: r.error })
      }
    } catch (err) {
      console.error('[billing attach-grn-split]', err)
      return ({ fileHash, poNumber, outcome: 'error', error: 'attach_failed' })
    }
  }
  const results: Result[] = new Array(parts.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, async () => {
    while (next < parts.length) { const i = next++; results[i] = await one(parts[i]) }
  }))
  res.json({ ok: results.every(r => r.outcome !== 'error'), results })
})

// Remove a duplicate from B2B Billing — a GRN (GrnDocument) or an imported sheet invoice. Plant manager only. Soft: the
// record is hidden from every total, kept for audit (who / when / reason), restorable, and never resurrected by a
// re-forward or re-import. MFlow dispatches and tax invoices are NOT removable here — receivables, stock, closeout and
// traceability hang off them. Body: { kind: 'grn' | 'invoice', id, reason }.
const removeKind = (k: unknown): 'grn' | 'invoice' | null => k === 'grn' || k === 'invoice' ? k : null
router.post('/remove', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const b = req.body ?? {}
  const kind = removeKind(b.kind)
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 300) : ''
  if (!kind || !isId(b.id)) return res.status(400).json({ error: 'bad_request' })
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const stamp = { removedAt: new Date(), removedBy: res.locals.uid, removedByName: res.locals.displayName ?? null, removeReason: reason }
  try {
    const Model: any = kind === 'grn' ? GrnDocument : ImportedInvoice
    const doc = await Model.findOneAndUpdate({ _id: b.id, orgId, removedAt: null }, { $set: stamp }).select('_id').lean()
    if (!doc) return res.status(409).json({ error: 'stale' })   // gone, or already removed
    if (kind === 'invoice') {
      // Its receivable goes too — a duplicate invoice isn't owed twice.
      await AccountEntry.updateOne({ orgId, 'source.kind': 'imported_invoice', 'source.id': doc._id },
        { $set: { status: 'cancelled', note: `Invoice removed from B2B Billing by ${stamp.removedByName ?? 'a plant manager'}: ${reason}` } })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[billing remove]', err)
    res.status(500).json({ error: 'remove_failed' })
  }
})

router.post('/restore', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const b = req.body ?? {}
  const kind = removeKind(b.kind)
  if (!kind || !isId(b.id)) return res.status(400).json({ error: 'bad_request' })
  try {
    const Model: any = kind === 'grn' ? GrnDocument : ImportedInvoice
    const doc = await Model.findOneAndUpdate({ _id: b.id, orgId, removedAt: { $ne: null } },
      { $set: { removedAt: null, removedBy: null, removedByName: null, removeReason: null } }, { returnDocument: 'after' }).lean() as any
    if (!doc) return res.status(409).json({ error: 'stale' })
    if (kind === 'invoice') {
      const settled = doc.outstanding <= settledTolerance(doc.total)
      await AccountEntry.updateOne({ orgId, 'source.kind': 'imported_invoice', 'source.id': doc._id, status: 'cancelled' },
        { $set: { status: settled ? 'settled' : 'open', ...(settled ? { settledAt: new Date(), settledBy: IMPORT_UID } : {}),
                  note: `Restored on B2B Billing by ${res.locals.displayName ?? 'a plant manager'}.` } })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[billing restore]', err)
    res.status(500).json({ error: 'restore_failed' })
  }
})

// What has been removed, newest first — the page's "Removed" list.
// The register's MFlow invoices broken out by HSN and GST rate, for the "Export by HSN" CSV. The page
// passes the invoice ids of the rows it is showing, so the export follows its filters. A GET (not a
// POST carrying the selection) so the CA's read-only login can use it; capped per call, the page batches.
router.get('/invoice-hsn', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const ids = [...new Set(String(req.query.ids ?? '').split(',').map(s => s.trim()).filter(Boolean))]
  if (!ids.length) return res.status(400).json({ error: 'ids_required' })
  if (ids.length > 200) return res.status(400).json({ error: 'too_many' })
  if (!ids.every(isId)) return res.status(400).json({ error: 'invalid_value' })
  try {
    res.json({ rows: await invoiceHsnRows(res.locals.orgId, ids) })
  } catch (e) {
    console.error('billing invoice-hsn failed', e)
    res.status(500).json({ error: 'invoice_hsn_failed' })
  }
})

// Units on sheet-imported invoices (no lines of their own), from MFlow's dispatch or the client's GRN — for Export by HSN.
router.get('/sheet-invoice-qty', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const ids = [...new Set(String(req.query.ids ?? '').split(',').map(s => s.trim()).filter(Boolean))]
  if (!ids.length) return res.status(400).json({ error: 'ids_required' })
  if (ids.length > 200) return res.status(400).json({ error: 'too_many' })
  if (!ids.every(isId)) return res.status(400).json({ error: 'invalid_value' })
  try {
    res.json({ quantities: await sheetInvoiceQuantities(res.locals.orgId, ids) })
  } catch (e) {
    console.error('billing sheet-invoice-qty failed', e)
    res.status(500).json({ error: 'sheet_invoice_qty_failed' })
  }
})

router.get('/removed', requireAuth, async (_req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  try {
    const sel = 'removedAt removedByName removeReason clientGstin clientName'
    const [grns, invs] = await Promise.all([
      GrnDocument.find({ orgId, removedAt: { $ne: null } }).select(`${sel} grnNumber source lines.invoiceNo lines.value`).sort({ removedAt: -1 }).limit(200).lean() as any,
      ImportedInvoice.find({ orgId, removedAt: { $ne: null } }).select(`${sel} invoiceNo total invoiceDate`).sort({ removedAt: -1 }).limit(200).lean() as any,
    ])
    const items = [
      ...grns.map((d: any) => ({ kind: 'grn', id: String(d._id), label: `GRN ${d.grnNumber ?? '(no number)'}`, invoiceNo: [...new Set((d.lines ?? []).map((l: any) => l.invoiceNo).filter(Boolean))].join(', ') || null,
        value: Math.round((d.lines ?? []).reduce((s: number, l: any) => s + (l.value ?? 0), 0) * 100) / 100, client: d.clientName ?? d.clientGstin,
        removedAt: d.removedAt, removedByName: d.removedByName, reason: d.removeReason })),
      ...invs.map((i: any) => ({ kind: 'invoice', id: String(i._id), label: `Sheet invoice ${i.invoiceNo}`, invoiceNo: i.invoiceNo, value: i.total, client: i.clientName ?? i.clientGstin,
        removedAt: i.removedAt, removedByName: i.removedByName, reason: i.removeReason })),
    ].sort((a, b) => new Date(b.removedAt).getTime() - new Date(a.removedAt).getTime())
    res.json({ items })
  } catch (err) {
    console.error('[billing removed]', err)
    res.status(500).json({ error: 'removed_failed' })
  }
})

// Import pre-MFlow invoices from the Google Sheet's "B2B Summary" tab (spec 2026-10-18-imported-invoices-from-sheet.md).
// preview: { fileName, dataBase64, decisions? } → the plan (every in-scope row, its client, payment, issues, default decision).
// commit:  { dataBase64, decisions: { [sheetRow]: { skip?, clientGstin? } } } — re-parses server-side and re-plans, so
// amounts and numbers come from the file, never the body; a chosen client must be a known ClientTerms GSTIN.
const sheetFile = (b: any): string | null => {
  const d = typeof b?.dataBase64 === 'string' ? b.dataBase64 : ''
  return d && d.length < 15_000_000 ? d : null
}
const cleanDecisions = (raw: unknown): Decisions => {
  const out: Decisions = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw as Record<string, any>).slice(0, 5000)) {
    if (!/^\d{1,6}$/.test(k) || !v || typeof v !== 'object') continue
    out[k] = {
      ...(typeof v.skip === 'boolean' ? { skip: v.skip } : {}),
      ...(typeof v.clientGstin === 'string' && /^[0-9A-Z]{15}$/.test(v.clientGstin) ? { clientGstin: v.clientGstin } : {}),
    }
  }
  return out
}
const planForClient = (plan: Awaited<ReturnType<typeof buildPlan>>) => ({
  ...plan, rows: plan.rows.map(({ raw, ...r }) => ({ ...r, sheetGrnValue: raw.grnValue, pending: raw.pending, flag: raw.flag })),
})

router.post('/invoice-import/preview', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const data = sheetFile(req.body)
  if (!data) return res.status(400).json({ error: 'bad_request' })
  try {
    const rows = await parseInvoiceSheet(data)
    res.json(planForClient(await buildPlan(res.locals.orgId, rows, cleanDecisions(req.body?.decisions))))
  } catch (err: any) {
    if (err?.code === 'no_summary_tab') return res.status(400).json({ error: 'no_summary_tab' })
    console.error('[billing invoice-import preview]', err)
    res.status(400).json({ error: 'sheet_unreadable' })
  }
})

router.post('/invoice-import/commit', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const data = sheetFile(req.body)
  if (!data) return res.status(400).json({ error: 'bad_request' })
  let rows
  try { rows = await parseInvoiceSheet(data) } catch (err: any) {
    return res.status(400).json({ error: err?.code === 'no_summary_tab' ? 'no_summary_tab' : 'sheet_unreadable' })
  }
  try {
    const plan = await buildPlan(res.locals.orgId, rows, cleanDecisions(req.body?.decisions))
    const result = await commitPlan(res.locals.orgId, plan, data, { uid: res.locals.uid, name: res.locals.displayName ?? null })
    res.json({ ok: true, ...result })
  } catch (err) {
    console.error('[billing invoice-import commit]', err)
    res.status(500).json({ error: 'import_failed' })
  }
})

// ---- Invoice PDFs ----------------------------------------------------------------------------------------------
// One of our invoices raised outside MFlow, uploaded as its PDF. /read reads one PDF (Claude, ~10 s) into a cache;
// /preview and /commit take only file hashes and build the same plan the sheet import does, so the person approves
// exactly what gets written and amounts never come from the request body.

const hashList = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)))].slice(0, 50) : []
const orgGstin = async (orgId: string) => ((await Organization.findOne({ slug: orgId }).select('company.gstin').lean()) as any)?.company?.gstin ?? null

router.post('/invoice-pdf/read', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const data = sheetFile(req.body)
  if (!data) return res.status(400).json({ error: 'bad_request' })
  const fileUrl = typeof req.body?.fileUrl === 'string' ? req.body.fileUrl : null
  if (fileUrl && !isOrgStorageFileUrl(fileUrl, 'invoices', orgId)) return res.status(400).json({ error: 'bad_file_url' })
  const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.slice(0, 200) : null
  const fileHash = pdfHash(data)
  try {
    const hit = await InvoicePdfParseCache.findOne({ orgId, fileHash }).select('parsed').lean() as any
    const parsed: ParsedOurInvoice = hit?.parsed ?? await parseOurInvoicePdf(data)
    await InvoicePdfParseCache.updateOne({ orgId, fileHash }, { $set: { parsed, fileName, ...(fileUrl ? { fileUrl } : {}), createdAt: new Date() } }, { upsert: true })
    res.json({ fileHash, invoiceNo: parsed.invoiceNo, issue: pdfIssue(parsed, await orgGstin(orgId)) })
  } catch (err) {
    console.error('[billing invoice-pdf read]', err)
    res.status(400).json({ error: 'pdf_unreadable' })
  }
})

// The plan for these PDFs: one row each (sheetRow = position in the list, 1-based). The buyer GSTIN printed on the
// invoice picks the client unless the person chose one. Already in B2B Billing ⇒ never re-imported (that would wipe
// the sheet's payment record); commit only links the PDF to it.
async function pdfPlan(orgId: string, hashes: string[], decisions: Decisions) {
  const docs = await InvoicePdfParseCache.find({ orgId, fileHash: { $in: hashes } }).select('fileHash fileName fileUrl parsed').lean() as any[]
  const byHash = new Map(docs.map(d => [d.fileHash, d]))
  const gst = await orgGstin(orgId)
  const files = hashes.map((h, i) => {
    const d = byHash.get(h)
    const issue = !d ? 'expired' : pdfIssue(d.parsed, gst)
    return { fileHash: h, sheetRow: i + 1, fileName: d?.fileName ?? null, fileUrl: d?.fileUrl ?? null, parsed: d?.parsed as ParsedOurInvoice | undefined, issue: issue as string | null }
  })
  const ok = files.filter(f => !f.issue)
  const dec: Decisions = { ...decisions }
  for (const f of ok) if (f.parsed!.buyer.gstin && !dec[f.sheetRow]?.clientGstin) dec[f.sheetRow] = { ...dec[f.sheetRow], clientGstin: f.parsed!.buyer.gstin }
  const plan = await buildPlan(orgId, ok.map(f => toSheetRow(f.parsed!, f.sheetRow)), dec)
  const inPlan = new Set(plan.rows.map(r => r.sheetRow))
  for (const f of ok) if (!inPlan.has(f.sheetRow)) f.issue = 'before_cutoff'
  for (const r of plan.rows) {
    const ai = r.issues.find(i => i.code === 'already_imported')
    if (ai) { ai.detail = 'Already in B2B Billing — not imported again; this PDF is linked to it'; r.decision = 'skip' }
  }
  plan.summary.toImport = plan.rows.filter(r => r.decision === 'import').length
  plan.summary.toSkip = plan.rows.length - plan.summary.toImport
  const imp = plan.rows.filter(r => r.decision === 'import')
  plan.summary.invoiced = Math.round(imp.reduce((s, r) => s + r.total, 0))
  plan.summary.outstanding = Math.round(imp.filter(r => r.arStatus === 'open').reduce((s, r) => s + r.outstanding, 0))
  return { plan, files }
}

router.post('/invoice-pdf/preview', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const hashes = hashList(req.body?.fileHashes)
  if (!hashes.length) return res.status(400).json({ error: 'bad_request' })
  try {
    const { plan, files } = await pdfPlan(res.locals.orgId, hashes, cleanDecisions(req.body?.decisions))
    res.json({ ...planForClient(plan), files: files.map(({ parsed, ...f }) => ({ ...f, invoiceNo: parsed?.invoiceNo ?? null, buyer: parsed?.buyer.name ?? null })) })
  } catch (err) {
    console.error('[billing invoice-pdf preview]', err)
    res.status(500).json({ error: 'preview_failed' })
  }
})

router.post('/invoice-pdf/commit', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const hashes = hashList(req.body?.fileHashes)
  if (!hashes.length) return res.status(400).json({ error: 'bad_request' })
  try {
    const { plan, files } = await pdfPlan(orgId, hashes, cleanDecisions(req.body?.decisions))
    const pdfs = new Map(files.filter(f => !f.issue).map(f => [f.sheetRow, { fileHash: f.fileHash, fileUrl: f.fileUrl }]))
    const result = await commitPlan(orgId, plan, null, { uid: res.locals.uid, name: res.locals.displayName ?? null }, pdfs)
    // Already imported (from the sheet, usually): give it its PDF when it has none.
    let linked = 0
    for (const r of plan.rows.filter(x => x.clientGstin && x.issues.some(i => i.code === 'already_imported'))) {
      const url = pdfs.get(r.sheetRow)?.fileUrl
      if (!url) continue
      const u = await ImportedInvoice.updateOne({ orgId, clientGstin: r.clientGstin, looseKey: r.joinKey, fileUrl: null }, { $set: { fileUrl: url } })
      linked += u.modifiedCount
    }
    res.json({ ok: true, ...result, linked })
  } catch (err) {
    console.error('[billing invoice-pdf commit]', err)
    res.status(500).json({ error: 'import_failed' })
  }
})

export default router
