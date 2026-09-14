import 'dotenv/config'
import mongoose from 'mongoose'
import GrnReceipt from './models/GrnReceipt'
import { pdfHash } from './services/poDedup'
import { parseGrnPdf, type ParsedGrn } from './services/grnParse'
import { parseGrnXlsx } from './services/grnParseXlsx'
import { fetchInboundPdfBase64, fetchInboundXlsxBase64 } from './services/resendInbound'
import { attributeReceiptUploads } from './services/invoiceAttribution'

// Backfill per-invoice GRN attribution for GRNs filed before the B2B Billing register existed
// (spec 2026-09-15-b2b-billing-register-design.md §7). Two steps per upload:
//   1. Re-read the GRN to capture the invoice number printed on it (parsedInvoiceNo). Source bytes come from
//      the stored fileUrl (manual uploads) or, for inbound-email GRNs (no stored file), re-fetched from Resend
//      by sourceEmailId. The bytes must hash to the upload's fileHash, or the re-read is skipped — we never
//      attach a number from a different document. Only parsedInvoiceNo is written; quantities are untouched.
//   2. Attribute each upload to its challan (write-back placeholders, flag mismatches) — the same code the
//      live GRN commit runs. PO-level reconciliation, closeouts and AR are NOT recomputed.
//
// DRY-RUN BY DEFAULT (no parse writes, no attribution writes, no flags) — pass --commit to write.
// PDF re-reads call the Claude API (cost) — in a dry run too. --no-reparse skips step 1 (attribute by quantities only).
//
//   MONGODB_DB=mflow-dev npx ts-node src/backfill-grn-invoice-attribution.ts
//   MONGODB_DB=mflow-dev npx ts-node src/backfill-grn-invoice-attribution.ts --since=2026-08-01 --commit
//   Options: --org=<slug> (default millstory-bangalore)  --since=YYYY-MM-DD (GRN uploadedAt)  --no-reparse

const args = process.argv.slice(2)
const COMMIT = args.includes('--commit')
const REPARSE = !args.includes('--no-reparse')
const ORG = (args.find(a => a.startsWith('--org='))?.split('=')[1]) || 'millstory-bangalore'
const SINCE_RAW = args.find(a => a.startsWith('--since='))?.split('=')[1]
const SINCE = SINCE_RAW ? new Date(SINCE_RAW + 'T00:00:00.000Z') : null

async function readUpload(g: any): Promise<ParsedGrn | 'no_source' | 'hash_mismatch'> {
  let base64: string | null = null
  let isXlsx = false
  if (g.fileUrl) {
    const resp = await fetch(g.fileUrl)
    if (!resp.ok) return 'no_source'
    base64 = Buffer.from(await resp.arrayBuffer()).toString('base64')
    isXlsx = /\.(xlsx|xls)(\?|%3F|$)/i.test(g.fileUrl)
  } else if (g.sourceEmailId && process.env.RESEND_API_KEY) {
    const x = await fetchInboundXlsxBase64(g.sourceEmailId, process.env.RESEND_API_KEY)
    if (x && pdfHash(x.base64) === g.fileHash) { base64 = x.base64; isXlsx = true }
    else {
      const p = await fetchInboundPdfBase64(g.sourceEmailId, process.env.RESEND_API_KEY)
      base64 = p?.base64 ?? null
    }
  }
  if (!base64) return 'no_source'
  if (pdfHash(base64) !== g.fileHash) return 'hash_mismatch'
  return isXlsx ? parseGrnXlsx(base64) : parseGrnPdf(base64)
}

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI not set')
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`db "${mongoose.connection.name}" · org ${ORG} · ${COMMIT ? 'COMMIT' : 'DRY-RUN'} · reparse ${REPARSE ? 'on' : 'off'}${SINCE ? ` · since ${SINCE_RAW}` : ''}`)

  const q: any = { orgId: ORG, 'grns.0': { $exists: true } }
  if (SINCE) q['grns.uploadedAt'] = { $gte: SINCE }
  const receipts = await GrnReceipt.find(q)
  const t = { uploads: 0, reparsed: 0, invoiceFound: 0, noSource: 0, hashMismatch: 0, parseFailed: 0,
              byInvoiceNo: 0, byQty: 0, unallocated: 0, writtenBack: 0, flagged: 0, kept: 0 }
  const notes: Record<string, number> = {}

  for (const doc of receipts) {
    const poNumber = doc.get('poNumber') as string, clientGstin = doc.get('clientGstin') as string
    const grns = doc.get('grns') as any[]
    for (const g of grns) {
      t.uploads++
      if (!REPARSE || (g.parsedInvoiceNos ?? []).length) continue
      if (SINCE && new Date(g.uploadedAt) < SINCE) continue
      try {
        const r = await readUpload(g)
        if (r === 'no_source') { t.noSource++; continue }
        if (r === 'hash_mismatch') { t.hashMismatch++; continue }
        t.reparsed++
        if (r.invoiceNos?.length) { t.invoiceFound++; g.parsedInvoiceNos = r.invoiceNos }
        console.log(`  ${poNumber} · ${String(g.fileHash).slice(0, 8)} → invoice ${r.invoiceNos?.join(', ') || '(none on GRN)'}`)
      } catch (e) {
        t.parseFailed++
        console.error(`  ${poNumber} · ${String(g.fileHash).slice(0, 8)} → re-read failed`, (e as Error).message)
      }
    }

    // Same function the live GRN commit runs; in a dry run it writes nothing and the doc is never saved.
    const s = await attributeReceiptUploads(doc, ORG, poNumber, clientGstin, { dryRun: !COMMIT })
    for (const k of Object.keys(s) as (keyof typeof s)[]) t[k] += s[k]
    for (const g of grns) if (g.attributionNote) notes[g.attributionNote] = (notes[g.attributionNote] ?? 0) + 1
    if (COMMIT) { doc.markModified('grns'); await doc.save() }
  }

  console.log(`\n${receipts.length} receipts · ${t.uploads} GRN uploads`)
  if (REPARSE) console.log(`re-read ${t.reparsed} (invoice no found on ${t.invoiceFound}) · no source ${t.noSource} · hash mismatch ${t.hashMismatch} · failed ${t.parseFailed}`)
  console.log(`attributed by invoice no ${t.byInvoiceNo} · by qty ${t.byQty} · already pinned ${t.kept} · unallocated ${t.unallocated}`
    + (Object.keys(notes).length ? ` (${Object.entries(notes).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''))
  console.log(`${COMMIT ? '' : 'would '}write back ${t.writtenBack} invoice numbers · ${COMMIT ? '' : 'would '}flag ${t.flagged} mismatches`)
  if (!COMMIT) console.log('\nDRY-RUN — nothing written. Re-run with --commit to apply.')
  await mongoose.disconnect()
}

main().catch(async e => { console.error(e); await mongoose.disconnect(); process.exit(1) })
