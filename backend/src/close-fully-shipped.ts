// One-off (2026-10-18): close every open PO that has already shipped in full. The fully-shipped close used to run
// only on 'created' runs and only once EVERY PO in the run was done, so POs like 36023910006131 shipped in full and
// sat open. New dispatches close per PO (poExpiry.maybeCompletePoByNumber); this catches the ones already shipped.
// Dry run by default: npx ts-node src/close-fully-shipped.ts [--apply]
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import { memberPosFromDraft } from './services/poCloseout'
import { isPoClosed } from './services/dispatchOps'
import { isFullyShipped, maybeCompletePoByNumber } from './services/poExpiry'

async function main() {
  const apply = process.argv.includes('--apply')
  await connectDB()
  const drafts = await PoDraft.find({ status: { $in: ['review', 'created'] } })
  const due: { orgId: string; poNumber: string; clientGstin: string; client: string }[] = []
  for (const d of drafts) {
    const orgId = String(d.get('orgId'))
    for (const m of memberPosFromDraft(d)) {
      if (await isPoClosed(orgId, m.poNumber, m.clientGstin)) continue
      if (await isFullyShipped(orgId, d, m.poNumber, m.clientGstin)) due.push({ orgId, poNumber: m.poNumber, clientGstin: m.clientGstin, client: String(d.get('clientName') ?? '') })
    }
  }
  for (const p of due) console.log(`${p.orgId}\t${p.poNumber}\t${p.client}`)
  console.log(`${due.length} open PO(s) already shipped in full${apply ? '' : ' — dry run, nothing changed (--apply to close them)'}`)
  if (apply) {
    let closed = 0
    for (const p of due) if (await maybeCompletePoByNumber(p.orgId, p.poNumber, p.clientGstin)) closed++
    console.log(`closed ${closed}`)
  }
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
