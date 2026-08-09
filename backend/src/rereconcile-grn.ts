// Org-wide GRN re-reconcile backfill (spec item 3). Brings each stored GrnReceipt.reconciliation (+ its
// challan statuses, closeout snapshot, AR credit) in line with the current attribution + match-strategy
// rules (items 1 & 8) — the live grn-overview view already recomputes, but stored recon feeds MLOT / AR /
// cashflow, so those need this pass.
//
//   Dry run (default, NO writes): npx ts-node src/rereconcile-grn.ts [orgId]
//   Apply:                        npx ts-node src/rereconcile-grn.ts [orgId] --apply
//
// orgId defaults to millstory-bangalore. Dry run prints every PO whose received value or status WOULD
// change; apply calls reReconcilePoGrn (recompute → save → flip challans → refresh closeout → re-net AR).
import mongoose from 'mongoose'
import GrnReceipt from './models/GrnReceipt'
import { poDispatchedLines, reReconcilePoGrn } from './services/grnReceipt'
import { aggregateDispatched, aggregateReceived, grnMatchStrategy, reconcile } from './services/grnReconcile'

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const orgId = args.find(a => !a.startsWith('--')) ?? 'millstory-bangalore'
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI not set')
  await mongoose.connect(uri)

  const docs = await GrnReceipt.find({ orgId }).lean() as any[]
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} · org=${orgId} · ${docs.length} GRN receipts\n`)
  let changed = 0, oldTot = 0, newTot = 0
  for (const doc of docs) {
    const { lines, gstMode } = await poDispatchedLines(orgId, doc.poNumber, doc.clientGstin)
    const matchBy = grnMatchStrategy(doc.clientGstin)
    const dispatched = aggregateDispatched(lines, matchBy)
    const received = aggregateReceived(
      (doc.grns as any[]).flatMap(u => (u.parsedLines as any[]).map(p => ({
        clientSku: p.clientSku, batchCode: p.batchCode ?? undefined, receivedQty: p.receivedQty, po: doc.poNumber,
      }))), matchBy,
    )
    const recon = reconcile(dispatched, received, gstMode, matchBy)
    const oldRecv = Number(doc.reconciliation?.totalReceivedValue ?? 0)
    const newRecv = Number(recon.totalReceivedValue ?? 0)
    const newStatus = recon.hasDiscrepancy ? 'discrepancy' : 'reconciled'
    oldTot += oldRecv; newTot += newRecv
    const willChange = Math.abs(newRecv - oldRecv) > 0.5 || newStatus !== doc.status
    if (!willChange) continue
    changed++
    console.log(`${doc.poNumber.padEnd(26)} recv ₹${oldRecv.toFixed(0).padStart(9)} → ₹${newRecv.toFixed(0).padStart(9)} | ${String(doc.status).padEnd(11)} → ${newStatus}`)
    if (apply) await reReconcilePoGrn(orgId, doc.poNumber, doc.clientGstin)
  }
  console.log(`\n${apply ? 'Applied to' : 'Would change'} ${changed}/${docs.length} POs · recognized received ₹${oldTot.toFixed(0)} → ₹${newTot.toFixed(0)} (Δ ₹${(newTot - oldTot).toFixed(0)})`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
