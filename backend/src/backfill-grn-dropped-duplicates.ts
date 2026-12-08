import 'dotenv/config'
import mongoose from 'mongoose'
import GrnReceipt from './models/GrnReceipt'
import GrnDocument from './models/GrnDocument'
import { commitGrn, grnContentSig } from './services/grnReceipt'
import { rereadGrnUpload } from './services/grnReread'

// Re-file GRNs that the old content-dedup silently dropped (fixed 2026-12-08).
//
// Until then commitGrn treated any GRN whose lines matched one already on the PO as a re-forward and skipped
// it — with no notification. A client shipping the same quantity against one long-running PO (FirstClub:
// ~149/150 units of one SKU daily, each delivery its own GRN number) lost every repeat. B2B Billing still
// filed them (GrnDocument, deduped by GRN number), so the documents exist; only the PO's GrnReceipt — which
// the GRN page, PO reconciliation and the MIS acceptance share read — is short.
//
// Candidates: a live GrnDocument tied to a PO, whose file is on NO receipt, on a PO that HAS a receipt, and
// whose lines match an entry already on that receipt (the exact signature of the bug — other unfiled GRNs
// were held for a human on purpose and are only listed). Each is re-filed through commitGrn with the new
// GRN-number-aware dedup, so a true re-forward (same GRN number) is still refused. No auto-dispatch: this
// is a backfill, not a GRN arriving.
//
// Lines are RE-READ from the GRN's own bytes (stored file, else Resend by email id; hash-checked), because
// billing's copy keeps only the accepted qty — not damaged/rejected/batch. When the bytes are gone (30-day
// file retention, Resend no longer has the email) it falls back to billing's copy: accepted qty only,
// damaged/rejected left blank, and the entry is labelled "qty only". Accepted qty is what reconciliation
// and the MIS acceptance read, so that is the number that must be right. Re-reads call the Claude API, in a
// dry run too (~1 call per candidate).
//
// DRY-RUN BY DEFAULT — pass --commit to write. Honours MONGODB_DB like the other backfills:
//   npx ts-node src/backfill-grn-dropped-duplicates.ts                     (local mflow_dev)
//   MONGODB_DB= npx ts-node src/backfill-grn-dropped-duplicates.ts --commit (the URI's db = prod)
//   Options: --org=<slug> (default millstory-bangalore)

const args = process.argv.slice(2)
const COMMIT = args.includes('--commit')
const ORG = (args.find(a => a.startsWith('--org='))?.split('=')[1]) || 'millstory-bangalore'

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI not set')
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`db "${mongoose.connection.name}" · org ${ORG} · ${COMMIT ? 'COMMIT' : 'DRY-RUN'}`)

  const receipts = await GrnReceipt.find({ orgId: ORG }).select('poNumber clientGstin grns.fileHash grns.parsedLines').lean() as any[]
  const onReceipt = new Set(receipts.flatMap(r => (r.grns ?? []).map((g: any) => g.fileHash)))
  const receiptBy = new Map(receipts.map(r => [`${r.clientGstin}::${r.poNumber}`, r]))
  const docs = await GrnDocument.find({ orgId: ORG, removedAt: null, poNumber: { $ne: null } }).sort({ uploadedAt: 1 }).lean() as any[]

  const tally: Record<string, number> = {}
  const bump = (k: string) => { tally[k] = (tally[k] ?? 0) + 1 }
  for (const d of docs) {
    if (onReceipt.has(d.fileHash)) continue
    const r = receiptBy.get(`${d.clientGstin}::${d.poNumber}`)
    if (!r) continue
    const thin = `${d.poNumber} GRN ${d.grnNumber ?? '(no number)'} ${(d.lines ?? []).map((l: any) => `${l.clientSku}×${l.qty}`).join(', ')}`
    let reread: Awaited<ReturnType<typeof rereadGrnUpload>> | null = null
    try { reread = await rereadGrnUpload({ fileUrl: d.fileUrl, sourceEmailId: d.sourceEmailId, fileHash: d.fileHash }) }
    catch (e) { console.error(`  ! ${thin}: re-read failed`, (e as Error).message) }
    const fromBytes = !!reread && typeof reread !== 'string' && !!reread.lines?.length
    const parsed = fromBytes ? reread as Exclude<typeof reread, string | null> : null
    const parsedLines = parsed
      ? parsed.lines.map(l => ({
          clientSku: String(l.clientSku), batchCode: l.batchCode ?? null, receivedQty: Number(l.receivedQty) || 0,
          damagedQty: l.damagedQty ?? null, rejectedQty: l.rejectedQty ?? null,
        }))
      : (d.lines ?? []).map((l: any) => ({ clientSku: String(l.clientSku), batchCode: null, receivedQty: Number(l.qty) || 0, damagedQty: null, rejectedQty: null }))
    if (!fromBytes) bump('qty_only')
    const label = `${fromBytes ? '' : '[qty only] '}${d.poNumber} GRN ${d.grnNumber ?? '(no number)'} ${parsedLines.map((l: any) => `${l.clientSku}×${l.receivedQty}${l.rejectedQty ? ` (rej ${l.rejectedQty})` : ''}${l.damagedQty ? ` (dmg ${l.damagedQty})` : ''}`).join(', ')}`
    // Qty-only lines carry no damaged/rejected, so compare them on SKU + accepted qty alone.
    const qtySig = (ls: any[]) => (ls ?? []).map(l => `${l.clientSku}:${Number(l.receivedQty) || 0}`).sort().join('|')
    const sig = fromBytes ? grnContentSig(parsedLines) : qtySig(parsedLines)
    if (!(r.grns ?? []).some((g: any) => (fromBytes ? grnContentSig(g.parsedLines) : qtySig(g.parsedLines)) === sig)) { bump('not_this_bug'); console.log(`  skip (not a content-dup drop): ${label}`); continue }
    if (!d.grnNumber) { bump('no_grn_number'); console.log(`  skip (no GRN number — can't tell it from a re-forward): ${label}`); continue }
    if (!COMMIT) { bump('would_file'); console.log(`  would file: ${label}`); continue }
    const res = await commitGrn(ORG, d.poNumber, d.clientGstin, {
      uploadedBy: 'backfill-grn-dropped-duplicates', uploadedByName: fromBytes ? 'Backfill: GRN dropped as duplicate' : 'Backfill: GRN dropped as duplicate (qty only)',
      fileHash: d.fileHash, fileUrl: d.fileUrl ?? null, parsedPoNumber: d.parsedPoNumber ?? null, grnNumber: d.grnNumber,
      parsedInvoiceNos: parsed?.invoiceNos?.length ? parsed.invoiceNos : [...new Set<string>((d.lines ?? []).map((l: any) => l.invoiceNo).filter(Boolean))],
      parsedLines,
      ...(d.source === 'inbound_email' ? { source: 'inbound_email' as const, sourceEmailId: d.sourceEmailId ?? null } : {}),
    })
    bump(res.ok ? 'filed' : `refused_${res.error}`)
    console.log(`  ${res.ok ? 'filed' : `REFUSED (${res.error})`}: ${label}`)
  }
  console.log('\n', tally)
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
