import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { pdfHash } from '../services/poDedup'
import { parseGrnPdf, type ParsedGrn } from '../services/grnParse'
import { parseGrnXlsx, parseGrnCsv } from '../services/grnParseXlsx'
import { resolveGrnToPo, resolvePoForClient } from '../services/grnMatch'
import { commitGrn, poDispatchedLines } from '../services/grnReceipt'
import { checkGrnSkus } from '../services/grnSkuValidate'
import { fileGrnDocument, normGstin } from '../services/grnDocument'
import GrnParseCache from '../models/GrnParseCache'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { shortNameMap } from '../services/clientShortNames'

const router = Router()

const CHALLAN_ROLES = ['supervisor', 'ops_manager', 'plant_manager']   // matches challans.ts:21
const canOperate = (res: any) => CHALLAN_ROLES.some(r => hasRole(res, r))

// Phase 1: parse each uploaded GRN once, cache the parse (authoritative for commit), return a preview row.
router.post('/resolve', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const files = Array.isArray(req.body?.files) ? req.body.files : []
  const results: any[] = []
  const shortNames = await shortNameMap(orgId)
  const withShort = (c: { clientGstin: string } | undefined) => c ? { ...c, clientShortName: shortNames.get(c.clientGstin) ?? null } : c
  for (const f of files) {
    const dataBase64 = String(f?.dataBase64 ?? '')
    const fileUrl = typeof f?.fileUrl === 'string' ? f.fileUrl : undefined
    const fileName = typeof f?.fileName === 'string' ? f.fileName : undefined
    if (!dataBase64) { results.push({ fileName, resolution: 'no_po', parsedPoNumber: null, parsedClient: { name: null, gstin: null }, fileHash: '', error: 'no_file' }); continue }
    // Reject a fileUrl that isn't this org's GRN prefix (the client uploads to grn/{orgId}/...).
    if (fileUrl && !fileUrl.includes(`/grn%2F${orgId}%2F`) && !fileUrl.includes(`/grn/${orgId}/`)) {
      results.push({ fileName, resolution: 'no_po', parsedPoNumber: null, parsedClient: { name: null, gstin: null }, fileHash: '', error: 'bad_file_url' }); continue
    }
    const fileHash = pdfHash(dataBase64)   // hashes the raw bytes — format-agnostic dedup key
    try {
      // Pick the parser by file extension: xlsx/csv reuse the mapped-column spreadsheet parser (built for
      // the inbound Excel GRN); everything else is a PDF. Spreadsheets carry no client name/GSTIN.
      const ext = (fileName ?? '').toLowerCase().split('.').pop() ?? ''
      const parsed: ParsedGrn =
        ext === 'xlsx' || ext === 'xls' ? await parseGrnXlsx(dataBase64)
        : ext === 'csv' ? await parseGrnCsv(dataBase64)
        : await parseGrnPdf(dataBase64)
      // A debit note is not a receipt — filing it would write phantom received quantities (see grnParse).
      if (parsed.documentKind === 'debit_note') {
        results.push({ fileName, resolution: 'no_po', parsedPoNumber: parsed.poNumber ?? null, parsedClient: parsed.client, fileHash, error: 'debit_note_not_grn' }); continue
      }
      await GrnParseCache.updateOne(
        { orgId, fileHash },
        { $set: { fileUrl: fileUrl ?? null, parsedPoNumber: parsed.poNumber ?? null, parsedInvoiceNos: parsed.invoiceNos ?? [], parsedClient: parsed.client, parsedLines: parsed.lines, grnNumber: parsed.grnNumber ?? null, grnDate: parsed.grnDate ?? null, createdAt: new Date() } },
        { upsert: true },
      )
      const r = await resolveGrnToPo(orgId, parsed, fileHash, fileUrl)
      // Give the reviewer something to JUDGE with (not a blind OK): the exact parsed lines, and — when
      // the PO matched — the units we actually DISPATCHED per SKU, so the UI can flag zero-qty lines,
      // SKUs not on the PO, and received-vs-dispatched gaps before the operator commits.
      let dispatched: { clientSku: string; dispatchedUnits: number }[] | undefined
      // Unrecognised-SKU hint for the reviewer: parsed SKUs that aren't a known code for the matched
      // client (likely LLM mis-reads). Surfaced only — the reviewer decides; commit still uses the
      // tamper-proof cached parse. Same check the inbound-email path HARD-gates on (services/inboundGrn.ts).
      let skuValidation: { unknown: { clientSku: string; suggestion: string | null }[] } | undefined
      if (r.matchedPo) {
        try {
          const { lines } = await poDispatchedLines(orgId, r.matchedPo.poNumber, r.matchedPo.clientGstin)
          const m = new Map<string, number>()
          for (const l of lines) m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
          dispatched = [...m].map(([clientSku, dispatchedUnits]) => ({ clientSku, dispatchedUnits }))
        } catch (e) { console.error('[grn resolve dispatched]', e) }
        try {
          const known = await ClientSkuMapping.find({ orgId, clientGstin: r.matchedPo.clientGstin }).distinct('clientSku') as string[]
          const check = checkGrnSkus(parsed.lines, known)
          if (!check.ok) skuValidation = { unknown: check.unknown.map(u => ({ clientSku: u.clientSku, suggestion: u.suggestion })) }
        } catch (e) { console.error('[grn resolve sku-validate]', e) }
      }
      results.push({
        fileName, ...r, matchedPo: withShort(r.matchedPo), candidatePos: r.candidatePos?.map(withShort),
        parsedLines: parsed.lines, parsedClient: parsed.client, dispatched, skuValidation,
      })
    } catch (err) {
      console.error('[grn resolve]', err)
      results.push({ fileName, fileHash, resolution: 'no_po', parsedPoNumber: null, parsedClient: { name: null, gstin: null }, error: 'grn_parse_failed' })
    }
  }
  res.json({ results })
})

// The cached parse in ParsedGrn shape (billing fields included) — never the request body.
const parsedFromCache = (c: any): ParsedGrn => ({
  poNumber: c.parsedPoNumber ?? null, invoiceNos: c.parsedInvoiceNos ?? [],
  client: { name: c.parsedClient?.name ?? null, gstin: c.parsedClient?.gstin ?? null },
  lines: c.parsedLines ?? [], grnNumber: c.grnNumber ?? null, grnDate: c.grnDate ?? null,
})

// Phase 2: commit reviewed rows. Parse comes from the cache (NOT the body) → tamper-proof quantities.
router.post('/commit', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const items = Array.isArray(req.body?.items) ? req.body.items : []
  const results: any[] = []
  for (const it of items) {
    const fileHash = String(it?.fileHash ?? '')
    const typedPoNumber = String(it?.poNumber ?? '').trim()
    const clientGstin = String(it?.clientGstin ?? '').trim()
    // Billing-only: the GRN's PO isn't in MFlow (PO ingestion was missed). It still counts on B2B Billing — filed
    // to GrnDocument only, never to a GrnReceipt (no PO to reconcile against). Spec 2026-10-08 §4.
    if (it?.billingOnly === true) {
      if (!fileHash) { results.push({ fileHash, ok: false, error: 'bad_request' }); continue }
      try {
        const cached = await GrnParseCache.findOne({ orgId, fileHash }).lean() as any
        if (!cached) { results.push({ fileHash, ok: false, error: 'parse_expired' }); continue }
        const r = await fileGrnDocument({
          orgId, parsed: parsedFromCache(cached), fileHash, fileUrl: cached.fileUrl ?? null, source: 'upload',
          uploadedBy: res.locals.uid, uploadedByName: res.locals.displayName ?? null, fallbackGstin: normGstin(clientGstin),
        })
        if (r.ok) await GrnParseCache.deleteOne({ orgId, fileHash })
        results.push(r.ok ? { fileHash, ok: true, billingOnly: true } : { fileHash, ok: false, error: r.error === 'duplicate' ? 'duplicate_grn' : r.error })
      } catch (err) {
        console.error('[grn commit billing-only]', err)
        results.push({ fileHash, ok: false, error: 'grn_commit_failed' })
      }
      continue
    }
    if (!fileHash || !typedPoNumber || !clientGstin) { results.push({ fileHash, ok: false, error: 'bad_request' }); continue }
    try {
      // Canonicalize the operator-typed PO number against the org's real POs BEFORE committing — an
      // unresolved typo/bare-number/wrong PO must error here, not silently create an orphan GrnReceipt
      // under a poNumber no screen will ever find again.
      const poNumber = await resolvePoForClient(orgId, clientGstin, typedPoNumber)
      if (!poNumber) { results.push({ fileHash, ok: false, error: 'po_not_found' }); continue }
      // Cache lookup is inside the try so a transient DB failure fails only THIS row, not the whole batch.
      const cached = await GrnParseCache.findOne({ orgId, fileHash }).lean() as any
      if (!cached) { results.push({ fileHash, ok: false, error: 'parse_expired' }); continue }
      const r = await commitGrn(orgId, poNumber, clientGstin, {
        uploadedBy: res.locals.uid, uploadedByName: res.locals.displayName ?? null,
        fileHash, fileUrl: cached.fileUrl ?? null, parsedPoNumber: cached.parsedPoNumber ?? null,
        parsedInvoiceNos: cached.parsedInvoiceNos ?? [],
        parsedLines: cached.parsedLines ?? [],
      }, it?.confirmDuplicate === true)   // operator ticked "add anyway" past the content-dup warning
      if (r.ok) {
        // Also file it for B2B Billing. Non-fatal: the PO commit already succeeded; the backfill re-runs it.
        try {
          await fileGrnDocument({
            orgId, parsed: parsedFromCache(cached), fileHash, fileUrl: cached.fileUrl ?? null, source: 'upload',
            uploadedBy: res.locals.uid, uploadedByName: res.locals.displayName ?? null,
            poNumber, fallbackGstin: clientGstin,
          })
        } catch (e) { console.error('[grn commit billing]', e) }
        await GrnParseCache.deleteOne({ orgId, fileHash })
      }
      results.push({ fileHash, ...r })
    } catch (err) {
      console.error('[grn commit]', err)
      results.push({ fileHash, ok: false, error: 'grn_commit_failed' })
    }
  }
  res.json({ results })
})

export default router
