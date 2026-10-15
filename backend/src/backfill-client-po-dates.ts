// One-off (2026-10-15): give every OPEN Sales Order that has NO dispatch date its client's "N days after PO
// date" (services/clientPoDates). Orders already in MFlow have no stored PO PDF date, so the base is the IST
// day the order was created in MFlow (Tahsin chose this knowingly). Orders WITH a date are left alone, and
// clients with no N set are skipped. For a `created` order the date is also pushed onto its active jobs,
// the same propagation PATCH /po/:id does. Emits no rush flag/email — a bulk correction, not a new rush.
//
// Dry run by default. Usage:
//   MONGODB_DB=mflow npx ts-node src/backfill-client-po-dates.ts <orgId>           # preview
//   MONGODB_DB=mflow npx ts-node src/backfill-client-po-dates.ts <orgId> --apply   # write
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ClientTerms from './models/ClientTerms'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { poDatePlusDays } from './services/clientPoDates'
import { isRush } from './services/poDates'
import { rescheduleJobTasks } from './services/taskEngine'

async function main() {
  const orgId = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!orgId || orgId.startsWith('--')) throw new Error('usage: backfill-client-po-dates.ts <orgId> [--apply]')
  await connectDB()
  console.log(`db=${mongoose.connection.name} org=${orgId} mode=${apply ? 'APPLY' : 'dry-run'}`)

  const terms = await ClientTerms.find({ orgId, dispatchDaysFromPoDate: { $ne: null } }).select('clientGstin dispatchDaysFromPoDate').lean() as any[]
  const daysOf = new Map(terms.map(t => [t.clientGstin as string, t.dispatchDaysFromPoDate as number]))
  const drafts = await PoDraft.find({ orgId, status: { $in: ['buffering', 'review', 'created'] }, dispatchTargetDate: null }).sort({ createdAt: 1 })
  const day = (d?: Date | null) => (d ? new Date(new Date(d).getTime() + 19800000).toISOString().slice(0, 10) : '—')
  let dated = 0, skipped = 0, jobsMoved = 0
  for (const d of drafts) {
    const days = daysOf.get(d.get('clientGstin') as string)
    if (days == null) { skipped++; console.log(`  skip  ${String(d.get('poNumber')).padEnd(24)} ${d.get('clientName')} — no "days after PO date" set for this client`); continue }
    const fixed = poDatePlusDays(days, (d.get('parsedPoDate') as string | undefined) ?? null, d.get('createdAt') as Date)
    const rush = isRush(fixed.date)
    dated++
    console.log(`  date  ${String(d.get('poNumber')).padEnd(24)} ${String(d.get('status')).padEnd(9)} created ${day(d.get('createdAt') as Date)} + ${days}d (${fixed.basis}) → ${day(fixed.date)}${rush ? '  rush' : ''}  ${d.get('clientName')}`)
    if (!apply) continue
    d.set({ dispatchTargetDate: fixed.date, poExpiryDate: fixed.date, rush })
    await d.save()
    if (d.get('status') !== 'created') continue
    for (const jid of ((d.get('createdJobIds') as any[]) ?? []).filter(Boolean)) {
      const job = await ProductionJob.findOne({ _id: jid, orgId })
      if (!job || ['dispatched', 'cancelled', 'completed'].includes(job.get('status') as string)) continue
      job.set('deliveryDeadline', fixed.date)
      job.set('priority', rush ? 'urgent' : 'normal')
      await job.save()
      jobsMoved++
      try { await rescheduleJobTasks(String(job._id), orgId) } catch (e) { console.error('  reschedule failed (non-fatal):', String(job._id), e) }
    }
  }
  console.log(`${drafts.length} open undated order(s): ${dated} ${apply ? 'dated' : 'would be dated'}, ${skipped} skipped (client has no rule)${apply ? `; ${jobsMoved} active job(s) re-dated` : ' — dry run, nothing written'}`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
