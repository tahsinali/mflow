// One-off: apply the FirstClub fixed-date rule (services/clientPoDates — dispatch target = expiry = created IST
// day + 6) to every OPEN FirstClub Sales Order. For a `created` order the new date is also pushed onto its
// still-active jobs (deliveryDeadline + priority + backward reschedule), the same propagation PATCH /po/:id does.
// Deliberately emits NO rush_po flag/email — this is a bulk correction, not a new rush.
//
// Dry run by default. Usage:
//   MONGODB_DB=mflow npx ts-node src/backfill-firstclub-po-dates.ts <orgId>           # preview
//   MONGODB_DB=mflow npx ts-node src/backfill-firstclub-po-dates.ts <orgId> --apply   # write
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ClientTerms from './models/ClientTerms'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { firstClubPoDate } from './services/clientPoDates'
import { isRush } from './services/poDates'
import { rescheduleJobTasks } from './services/taskEngine'

async function main() {
  const orgId = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!orgId || orgId.startsWith('--')) throw new Error('usage: backfill-firstclub-po-dates.ts <orgId> [--apply]')
  await connectDB()
  console.log(`db=${mongoose.connection.name} org=${orgId} mode=${apply ? 'APPLY' : 'dry-run'}`)

  const gstins = (await ClientTerms.find({ orgId, channel: 'firstclub' }).select('clientGstin').lean() as any[]).map(t => t.clientGstin)
  const drafts = await PoDraft.find({ orgId, clientGstin: { $in: gstins }, status: { $in: ['buffering', 'review', 'created'] } }).sort({ createdAt: 1 })
  const day = (d?: Date | null) => (d ? new Date(new Date(d).getTime() + 19800000).toISOString().slice(0, 10) : '—')
  let jobsMoved = 0
  for (const d of drafts) {
    const next = firstClubPoDate(d.get('createdAt') as Date)
    const rush = isRush(next)
    console.log(`${String(d.get('poNumber')).padEnd(28)} ${String(d.get('status')).padEnd(9)} created ${day(d.get('createdAt') as Date)}  target ${day(d.get('dispatchTargetDate') as Date)}→${day(next)}  expiry ${day(d.get('poExpiryDate') as Date)}→${day(next)}${rush ? '  rush' : ''}`)
    if (!apply) continue
    d.set({ dispatchTargetDate: next, poExpiryDate: next, rush })
    await d.save()
    if (d.get('status') !== 'created') continue
    for (const jid of ((d.get('createdJobIds') as any[]) ?? []).filter(Boolean)) {
      const job = await ProductionJob.findOne({ _id: jid, orgId })
      if (!job || ['dispatched', 'cancelled', 'completed'].includes(job.get('status') as string)) continue
      job.set('deliveryDeadline', next)
      job.set('priority', rush ? 'urgent' : 'normal')
      await job.save()
      jobsMoved++
      try { await rescheduleJobTasks(String(job._id), orgId) } catch (e) { console.error('  reschedule failed (non-fatal):', String(job._id), e) }
    }
  }
  console.log(`${drafts.length} open FirstClub order(s)${apply ? `; ${jobsMoved} active job(s) re-dated` : ' — dry run, nothing written'}`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
