import mongoose from 'mongoose'
import dotenv from 'dotenv'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import Organization from './models/Organization'
import { flourWorkflow } from './workflows/flour'
import { computeStageDueDates, SchedulingSettings } from './services/scheduling'
import { holidayDates } from './services/attendanceCalendar'

dotenv.config()

const ORG = process.argv[2] || 'millstory-bangalore'
const stageOf = new Map(flourWorkflow.map((t) => [t.taskType, t.stage]))
const OPEN = ['pending', 'in_progress', 'qc_hold'] as const

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)
  const org = await Organization.findOne({ slug: ORG })
  const s = org?.get('settings') as any
  const sched: SchedulingSettings = {
    leadTimeOffsetDays: s?.leadTimeOffsetDays ?? { milling: 2, sieving: 2, packing: 1, dispatch: 0 },
    weeklyOffDays: s?.weeklyOffDays ?? [0],
    holidays: [...holidayDates(s)],
  }

  const jobs = await ProductionJob.find({ orgId: ORG, status: { $in: OPEN } })
  let jobsUpdated = 0, tasksUpdated = 0
  for (const job of jobs) {
    if (!job.deliveryDeadline) continue
    const { dueByStage, rushClamped } = computeStageDueDates(job.deliveryDeadline, sched, new Date())
    await ProductionJob.findByIdAndUpdate(job._id, { rushClamped })
    jobsUpdated++
    const tasks = await Task.find({ jobId: job._id })
    for (const t of tasks) {
      const stage = stageOf.get(t.taskType)
      if (!stage) continue
      await Task.findByIdAndUpdate(t._id, { dueDate: dueByStage[stage] })
      tasksUpdated++
    }
  }
  console.log(`Backfilled ${jobsUpdated} jobs, ${tasksUpdated} tasks for org ${ORG}.`)
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
