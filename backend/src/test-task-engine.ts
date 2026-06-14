import 'dotenv/config'
import { connectDB } from './db'
import { createTasksForJob } from './services/taskEngine'
import Task from './models/Task'
import mongoose from 'mongoose'

async function test() {
  await connectDB()
  const fakeJobId = new mongoose.Types.ObjectId()
  const tasks = await createTasksForJob(fakeJobId.toString(), 'millstory-bangalore', 'flour')
  console.log(`Created ${tasks.length} tasks`)
  const ready = await Task.find({ jobId: fakeJobId, status: 'ready' })
  console.log(`Ready tasks: ${ready.map(t => t.taskType).join(', ')}`)
  await Task.deleteMany({ jobId: fakeJobId })
  process.exit(0)
}

test()
