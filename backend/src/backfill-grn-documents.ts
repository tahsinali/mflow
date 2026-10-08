import 'dotenv/config'
import mongoose from 'mongoose'
import GrnReceipt from './models/GrnReceipt'
import GrnDocument from './models/GrnDocument'
import Challan from './models/Challan'
import { rereadGrnUpload } from './services/grnReread'
import { buildDocLines, fileGrnDocument, normGstin, poPriceTable, type PoPrice } from './services/grnDocument'
import type { ParsedGrn } from './services/grnParse'

// Mirror already-filed GRNs into GrnDocument, the B2B Billing source of truth (spec
// 2026-10-08-b2b-billing-grn-source-of-truth.md §7). GRNs filed before that change exist only as GrnReceipt uploads,
// so until this runs their value is missing from the billing page.
//
// Per upload (uploadedAt ≥ --since, default 2026-09-01) without a GrnDocument yet:
//   1. Re-read the GRN from its bytes (stored fileUrl, or re-fetched from Resend by sourceEmailId; hash-checked) to
//      get the billing fields — per-line invoice no/date, rate, GST, printed totals, GRN no/date.
//   2. If the bytes are gone (no file kept, Resend no longer has the email, or a parse error), rebuild from the
//      stored quantities instead, priced at the PO price (else the pinned dispatch's sell price) and dated by the
//      dispatch the upload is pinned to. That keeps the page at least where it was before this change.
// GRNs that bounced and were never filed are NOT here — re-forward those emails to the GRN inbox.
//
// DRY-RUN BY DEFAULT (no writes) — pass --commit to write. Re-reads call the Claude API (cost), in a dry run too.
// --no-reread skips step 1 (stored quantities only; no API cost).
//
//   MONGODB_DB=mflow-dev npx ts-node src/backfill-grn-documents.ts
//   npx ts-node src/backfill-grn-documents.ts --commit
//   Options: --org=<slug> (default millstory-bangalore)  --since=YYYY-MM-DD  --no-reread

const args = process.argv.slice(2)
const COMMIT = args.includes('--commit')
const REREAD = !args.includes('--no-reread')
const ORG = (args.find(a => a.startsWith('--org='))?.split('=')[1]) || 'millstory-bangalore'
const SINCE_RAW = args.find(a => a.startsWith('--since='))?.split('=')[1] || '2026-09-01'
const SINCE = new Date(SINCE_RAW + 'T00:00:00+05:30')

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI not set')
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`db "${mongoose.connection.name}" · org ${ORG} · ${COMMIT ? 'COMMIT' : 'DRY-RUN'} · reread ${REREAD ? 'on' : 'off'} · since ${SINCE_RAW}`)

  const receipts = await GrnReceipt.find({ orgId: ORG, 'grns.uploadedAt': { $gte: SINCE } }).lean() as any[]
  const tally: Record<string, number> = {}
  const bump = (k: string) => { tally[k] = (tally[k] ?? 0) + 1 }
  let total = 0

  for (const r of receipts) for (const g of r.grns ?? []) {
    if (new Date(g.uploadedAt) < SINCE) continue
    const tag = `${r.poNumber} ${String(g.fileHash).slice(0, 8)} (${new Date(g.uploadedAt).toISOString().slice(0, 10)}, ${g.source ?? 'upload'})`
    if (await GrnDocument.exists({ orgId: ORG, fileHash: g.fileHash })) { bump('already_filed'); continue }

    let parsed: ParsedGrn | null = null
    let how = 'stored'
    if (REREAD) {
      try {
        const got = await rereadGrnUpload(g)
        if (typeof got === 'string') bump(`reread_${got}`)
        else if (got.documentKind === 'debit_note') bump('reread_debit_note')
        else { parsed = got; how = 'reread' }
      } catch (e) { bump('reread_error'); console.error(`  ! ${tag}: re-read failed`, (e as Error).message) }
    }

    // Prices for SKUs the PO has none for: the pinned dispatch(es)' sell price (what the old page valued it at).
    const pinned = ((g.challanIds ?? []) as any[]).map(String)
    const chs = pinned.length ? await Challan.find({ orgId: ORG, _id: { $in: pinned } }).select('lines').lean() as any[] : []
    const fallbackPrices = new Map<string, PoPrice>()
    for (const c of chs) for (const l of c.lines ?? []) if (l.unitSellPrice != null && !fallbackPrices.has(l.clientSku)) fallbackPrices.set(l.clientSku, { unitPrice: Number(l.unitSellPrice), gstRate: Number(l.gstRate ?? 0) })

    if (!parsed) {
      const inv = (g.parsedInvoiceNos ?? []).length === 1 ? g.parsedInvoiceNos[0] : null
      parsed = {
        poNumber: g.parsedPoNumber ?? r.poNumber, invoiceNos: g.parsedInvoiceNos ?? [], client: { name: r.clientName ?? null, gstin: r.clientGstin },
        lines: (g.parsedLines ?? []).map((l: any) => ({ clientSku: l.clientSku, receivedQty: l.receivedQty, ...(inv ? { invoiceNo: inv } : {}) })),
      }
    }

    const prices = await poPriceTable(ORG, r.poNumber)
    for (const [k, v] of fallbackPrices) if (!prices.has(k)) prices.set(k, v)
    const lines = buildDocLines(parsed.lines, prices)
    const value = lines.reduce((s, l) => s + (l.value ?? 0), 0)
    const undatedNote = how === 'stored' && !pinned.length ? ' · UNDATED (not pinned to a dispatch — date it on the page)' : ''
    const unpriced = lines.filter(l => l.value == null).length
    console.log(`  ${how === 'reread' ? '+' : '~'} ${tag}: ${how}, ${lines.length} lines, ${inr(value)}`
      + `${parsed.grnNumber ? ` · GRN ${parsed.grnNumber}` : ''}${unpriced ? ` · ${unpriced} UNPRICED` : ''}`
      + `${lines.some(l => l.amountMismatch) ? ' · amount mismatch' : ''}${normGstin(parsed.client?.gstin) ? '' : ' · GSTIN from PO'}${undatedNote}`)

    if (!COMMIT) { bump(`would_file_${how}`); total += value; continue }
    const res = await fileGrnDocument({
      orgId: ORG, parsed, fileHash: g.fileHash, fileUrl: g.fileUrl ?? null, source: 'backfill', sourceEmailId: g.sourceEmailId ?? null,
      uploadedBy: g.uploadedBy, uploadedByName: g.uploadedByName ?? null, uploadedAt: new Date(g.uploadedAt),
      poNumber: r.poNumber, fallbackGstin: r.clientGstin, fallbackClientName: r.clientName ?? null, fallbackPrices,
    })
    if (res.ok) { bump(`filed_${how}`); total += value } else bump(`skipped_${res.error}`)
  }

  console.log('\n' + Object.entries(tally).map(([k, v]) => `${k}: ${v}`).join('\n'))
  console.log(`GRN value ${COMMIT ? 'filed' : 'that would be filed'}: ${inr(total)}`)
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
