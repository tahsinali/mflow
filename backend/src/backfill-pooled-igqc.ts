// One-off backfill for the pooled QM-checks fix (mflow-api-00272). The fix is forward-only: it
// re-locks / resolves pooled-sibling IG QC (and trial PSD) at merged completion. Pools whose sieve
// completed BEFORE the deploy still have redundant sibling qm_flour_moisture_test cards sitting
// `ready` in the QM queue (e.g. SH-30/SH-31 under SH-29, KH-9 under KH-7).
//
// For each pooled sibling (its siever_sieve_run tagged completionData.leadJobId) whose moisture test
// is NOT done, resolve it per the LEAD's state:
//   - lead moisture done  + lead job NOT qc_hold  -> sibling moisture done (merged)  [pool passed]
//   - lead job qc_hold                            -> sibling job qc_hold             [pool failed]
//   - lead moisture not done yet                  -> re-lock sibling moisture         [resolves on lead completion]
//
// Scoped to one org. Run:  cd backend && npx ts-node src/backfill-pooled-igqc.ts
import { connectDB } from './db'
import Task from './models/Task'
import ProductionJob from './models/ProductionJob'

const ORG = 'millstory-bangalore'

async function main() {
  await connectDB()
  const now = new Date()

  const sibSieves = await Task.find({
    orgId: ORG, taskType: 'siever_sieve_run', 'completionData.leadJobId': { $exists: true, $ne: null },
  }).select('jobId completionData').lean()

  let done = 0, relocked = 0, held = 0, skipped = 0
  for (const s of sibSieves) {
    const leadJobId = String((s as any).completionData?.leadJobId)
    const sibMoist = await Task.findOne({ orgId: ORG, jobId: (s as any).jobId, taskType: 'qm_flour_moisture_test' })
    if (!sibMoist || sibMoist.get('status') === 'done') { skipped++; continue }

    const leadJob = await ProductionJob.findById(leadJobId).select('status shortId').lean()
    const leadMoist = await Task.findOne({ orgId: ORG, jobId: leadJobId, taskType: 'qm_flour_moisture_test' }).select('status').lean()
    const sibShort = (await ProductionJob.findById((s as any).jobId).select('shortId').lean())?.shortId

    if ((leadJob as any)?.status === 'qc_hold') {
      await ProductionJob.findByIdAndUpdate((s as any).jobId, {
        status: 'qc_hold', holdReason: 'qm_flour_moisture_test failed (pooled, backfill)', heldAt: now,
      })
      held++
      console.log(`qc_hold  ${sibShort} (pool lead ${(leadJob as any)?.shortId} failed)`)
    } else if ((leadMoist as any)?.status === 'done') {
      await Task.findByIdAndUpdate(sibMoist._id, {
        status: 'done', completedAt: now, durationMinutes: 0, assignedTo: 'system',
        completionData: { merged: true, leadJobId, backfill: 'pooled-qm-checks-00272' },
      })
      done++
      console.log(`done     ${sibShort} (mirrors passed lead ${(leadJob as any)?.shortId})`)
    } else {
      await Task.findByIdAndUpdate(sibMoist._id, { status: 'locked', $unset: { readyAt: '' } })
      relocked++
      console.log(`relock   ${sibShort} (lead ${(leadJob as any)?.shortId} IG QC still pending)`)
    }
  }

  console.log(`\nBackfill complete — done(merged): ${done}, re-locked: ${relocked}, quarantined: ${held}, skipped: ${skipped}`)
  process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
