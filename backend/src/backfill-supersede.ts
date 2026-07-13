import 'dotenv/config'
import mongoose from 'mongoose'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'

// One-off: retire existing "zombie" short parents — jobs that handed their shortfall to a makeup child
// AND finished all their own tasks, yet still sit pending/in_progress (never reach 'dispatched' on their
// own). Mark them 'superseded' so they stop reading as in-progress and stop blocking PO auto-completion.
// Scope to one org via ORG env (default the live org). Dry-run unless APPLY=1.
const ORG = process.env.ORG || 'millstory-bangalore'
const APPLY = process.env.APPLY === '1'

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB || 'mflow' })
  const candidates = await ProductionJob.find({ orgId: ORG, status: { $in: ['pending', 'in_progress'] } })
    .select('shortId status poNumber').lean()
  const toFix: { id: any; shortId: string; po: string }[] = []
  for (const j of candidates as any[]) {
    const hasChild = await ProductionJob.exists({ orgId: ORG, parentJobId: j._id })
    if (!hasChild) continue
    const openTask = await Task.exists({ orgId: ORG, jobId: j._id, status: { $in: ['ready', 'in_progress', 'locked'] } })
    if (openTask) continue
    toFix.push({ id: j._id, shortId: j.shortId, po: j.poNumber })
  }
  console.log(`${toFix.length} zombie short-parent job(s) to supersede in ${ORG}:`)
  for (const f of toFix) console.log(`  ${f.shortId}  (PO ${f.po})`)
  if (!APPLY) { console.log('\nDRY RUN — set APPLY=1 to apply.'); await mongoose.disconnect(); return }
  const r = await ProductionJob.updateMany(
    { _id: { $in: toFix.map(f => f.id) }, orgId: ORG, status: { $in: ['pending', 'in_progress'] } },
    { $set: { status: 'superseded' } },
  )
  console.log(`\nAPPLIED — ${r.modifiedCount} job(s) marked superseded.`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
