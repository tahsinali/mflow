// One-off: correct SO 6a5c9473a58960df8d0a2606 (MOKSH, "BLRPO126055 + MBFPO155285 + BLRPO126085 +
// BLRPO126101 + BLRPO126104") from a 20 Jul dispatch target to 21 Jul. Four of its five member POs
// parsed as 21 Jul from their PDFs; it was filed under the 20th by mistake, which also collided its
// soCode (MEG20) with the genuine 20 Jul MOKSH order.
//
// Mirrors PATCH /po/:id exactly — same parseDispatchTarget, same rush recompute, same propagation of
// the corrected deadline to every non-terminal created job followed by a task reschedule. Read-only
// unless --commit is passed.
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { rescheduleJobTasks } from './services/taskEngine'
import { parseDispatchTarget } from './routes/po'

const ORG_ID = 'millstory-bangalore'
const DRAFT_ID = '6a5c9473a58960df8d0a2606'
const NEW_DATE = '2026-07-21'
const FLAG_PO = 'BLRPO126101' // genuinely a 20 Jul PO; reported so its share can ship on time

const commit = process.argv.includes('--commit')

function isRush(d: Date | null): boolean {
  if (!d) return false
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const tomorrow = new Date(today); tomorrow.setDate(tomorrow.getDate() + 1)
  const day = new Date(d); day.setHours(0, 0, 0, 0)
  return day.getTime() <= tomorrow.getTime()
}

async function main() {
  await connectDB()
  console.log(`db "${mongoose.connection.name}" · ${commit ? 'COMMIT' : 'DRY RUN'}\n`)

  const draft = await PoDraft.findOne({ _id: DRAFT_ID, orgId: ORG_ID, status: { $in: ['review', 'created'] } })
  if (!draft) throw new Error('draft not found (or not in review/created)')

  const before = draft.get('dispatchTargetDate') as Date
  const after = parseDispatchTarget(NEW_DATE)
  console.log(`SO ${draft.get('poNumber')}`)
  console.log(`  dispatchTargetDate ${before?.toISOString()} → ${after.toISOString()}`)
  console.log(`  rush ${draft.get('rush')} → ${isRush(after)}\n`)

  // The one member PO that really is due on the 20th — report its per-SKU share.
  const sp = ((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === FLAG_PO)
  console.log(`${FLAG_PO} (genuinely 20 Jul) ordered:`)
  for (const l of (sp?.lines ?? [])) {
    console.log(`  ${l.clientSku ?? l.sku ?? '?'}  qty ${l.qty}  ${l.packSizeGrams ?? '?'}g  ${l.productLabel ?? ''}`)
  }
  console.log()

  const jobIds = ((draft.get('createdJobIds') as any[]) ?? []).filter(Boolean)
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId: ORG_ID })
  for (const job of jobs) {
    const st = job.get('status') as string
    const skip = ['dispatched', 'cancelled', 'completed'].includes(st)
    console.log(`  job ${job.get('shortId') ?? job._id} (${job.get('product')}, ${st})${skip ? ' — SKIPPED (terminal)' : ''}`)
  }

  if (!commit) { console.log('\nDry run — pass --commit to apply.'); await mongoose.disconnect(); return }

  draft.set('dispatchTargetDate', after)
  draft.set('rush', isRush(after))
  await draft.save()

  for (const job of jobs) {
    if (['dispatched', 'cancelled', 'completed'].includes(job.get('status') as string)) continue
    job.set('deliveryDeadline', after)
    job.set('priority', isRush(after) ? 'urgent' : 'normal')
    await job.save()
    try { await rescheduleJobTasks(String(job._id), ORG_ID) }
    catch (e) { console.error(`  [reschedule] non-fatal for ${job._id}:`, e) }
  }
  console.log(`\nApplied to draft + ${jobs.length} job(s).`)
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
