import 'dotenv/config'
import mongoose from 'mongoose'

// Read-only snapshot of jobs + task status. ESM resolves bare imports (mongoose, dotenv)
// from the FILE's location, so copy it into backend/ (where node_modules lives) to run:
//   cp .../verifier-ui/scripts/inspect-state.mjs ~/code/mflow/backend/ \
//     && (cd ~/code/mflow/backend && node inspect-state.mjs); rm ~/code/mflow/backend/inspect-state.mjs
const ORG = process.env.MFLOW_ORG || 'millstory-bangalore'

await mongoose.connect(process.env.MONGODB_URI)
const db = mongoose.connection.db
const jobs = await db.collection('productionjobs').find({ orgId: ORG }).toArray()
for (const j of jobs) {
  const tasks = await db.collection('tasks').find({ jobId: j._id }).toArray()
  const by = {}
  for (const t of tasks) by[t.status] = (by[t.status] || 0) + 1
  const active = tasks.filter(t => t.status === 'ready' || t.status === 'in_progress').map(t => `${t.taskType}:${t.status}`)
  console.log(`\nJOB ${String(j._id).slice(-6)} | ${j.product} | status=${j.status} | test=${j.isTest} | qty=${j.qty}${j.unit}`)
  console.log('  counts:', JSON.stringify(by))
  console.log('  active:', active.join(', ') || '(none)')
}
console.log('\nTOTAL jobs:', jobs.length)
process.exit(0)
