import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import GrnDocument from './models/GrnDocument'
import GrnReceipt from './models/GrnReceipt'
import { normInvoiceNo } from './services/grnParse'
import { fetchInboundZipNames } from './services/resendInbound'
import { podInvoicesFromNames, ourInvoiceDate } from './services/podInvoices'
import { resolvePoForClient } from './services/grnMatch'
import { commitGrn } from './services/grnReceipt'

// One-off: GRNs that came by email as a Hyperpure/Blinkit consolidated Excel before the POD-zip reading existed
// carry no invoice number or date, so B2B Billing can't join them to their invoice (they sit "awaiting" / undated)
// and most were never filed against their PO ("needs manual filing"). For each, re-read the email's zip from Resend
// (by sourceEmailId), take the invoice its `<PO>_<invoice>.pdf` names, and:
//   1. GrnDocument: set each line's invoice no. + that invoice's date (MFlow's, else an imported sheet invoice's);
//      grnDate falls back to the day the email came in, so nothing stays undated.
//   2. GrnReceipt: when the GRN was never filed against its PO and the PO is in MFlow, file it now (same commitGrn the
//      email path uses; attribution pins it to the dispatch).
// Dry run by default — prints what it would change. `--apply` writes. Needs RESEND_API_KEY (and MONGODB_DB=mflow for prod).
// Run: cd backend && MONGODB_DB=mflow RESEND_API_KEY=… npx ts-node src/backfill-grn-pod-invoices.ts [--apply]

const APPLY = process.argv.includes('--apply')
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)

async function main() {
  await connectDB()
  const apiKey = process.env.RESEND_API_KEY ?? ''
  if (!apiKey) throw new Error('RESEND_API_KEY is required')
  console.log(`${APPLY ? 'APPLYING to' : 'DRY RUN against'} db "${mongoose.connection.name}"`)

  const docs = await GrnDocument.find({ source: 'inbound_email', sourceEmailId: { $ne: null }, removedAt: null, isTest: { $ne: true },
    lines: { $not: { $elemMatch: { invoiceNo: { $ne: null } } } } }).lean() as any[]
  console.log(`${docs.length} email GRNs with no invoice number on any line`)
  const zipCache = new Map<string, Map<string, string[]>>()
  const tally = { invoiceSet: 0, noZip: 0, noPod: 0, severalPods: 0, dated: 0, receiptFiled: 0, receiptExists: 0, receiptSkipped: 0 }

  for (const d of docs) {
    const po = d.poNumber ?? d.parsedPoNumber
    let pods = zipCache.get(d.sourceEmailId)
    if (!pods) {
      const names = await fetchInboundZipNames(d.sourceEmailId, apiKey).catch(e => { console.log(`  ! ${d.sourceEmailId}: ${e.message}`); return [] as string[] })
      pods = podInvoicesFromNames(names)
      zipCache.set(d.sourceEmailId, pods)
      if (!names.length) tally.noZip++
    }
    const invs = po ? pods.get(po) ?? [] : []
    const set: Record<string, unknown> = {}
    let note = ''
    if (invs.length === 1) {
      const day = await ourInvoiceDate(d.orgId, invs[0], po)
      set.lines = d.lines.map((l: any) => ({ ...l, invoiceNo: invs[0], invoiceKey: normInvoiceNo(invs[0]), invoiceDate: l.invoiceDate ?? day }))
      note = `invoice ${invs[0]}${day ? ` (${day})` : ' (date unknown)'}`
      tally.invoiceSet++
    } else if (invs.length > 1) { note = `several invoices ${invs.join(', ')} — left for the receipt's qty fit`; tally.severalPods++ }
    else { note = 'no POD for this PO in the zip'; tally.noPod++ }
    if (!d.grnDate) { set.grnDate = istDay(new Date(d.uploadedAt)); tally.dated++ }

    // Reconciliation: file against the PO if it never was.
    let receipt = ''
    const filed = await GrnReceipt.exists({ orgId: d.orgId, 'grns.fileHash': d.fileHash })
    if (filed) { receipt = 'already filed against its PO'; tally.receiptExists++ }
    else {
      const canon = po ? await resolvePoForClient(d.orgId, d.clientGstin, po) : null
      if (!canon) { receipt = 'PO not in MFlow — billing only'; tally.receiptSkipped++ }
      else {
        receipt = `file against ${canon}`
        if (APPLY) {
          const r = await commitGrn(d.orgId, canon, d.clientGstin, {
            uploadedBy: 'inbound-email', uploadedByName: d.uploadedByName ?? 'Inbound (backfill)', fileHash: d.fileHash, fileUrl: d.fileUrl ?? null,
            parsedPoNumber: d.parsedPoNumber ?? po, parsedInvoiceNos: invs,
            parsedLines: d.lines.map((l: any) => ({ clientSku: l.clientSku, receivedQty: l.qty })),
            source: 'inbound_email', sourceEmailId: d.sourceEmailId,
          })
          receipt += r.ok ? ' ✓' : ` ✗ ${r.error}`
          if (r.ok) tally.receiptFiled++
        } else tally.receiptFiled++
      }
    }
    console.log(`${d.clientName ?? d.clientGstin} · PO ${po ?? '—'} · ${d.lines.length} lines · ${note} · ${receipt}`)
    if (APPLY && Object.keys(set).length) await GrnDocument.updateOne({ _id: d._id, orgId: d.orgId }, { $set: set })
  }
  console.log(JSON.stringify(tally))
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
