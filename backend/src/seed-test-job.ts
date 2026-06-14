import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { createTasksForJob } from './services/taskEngine'

async function seed() {
  await connectDB()

  const job = await ProductionJob.create({
    orgId: 'millstory-bangalore',
    product: 'Ragi Flour',
    productCategory: 'flour',
    qty: 100,
    unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    clientName: 'FirstClub',
    grainVariety: 'ragi',
    createdBy: 'seed-script',
  })

  await createTasksForJob(job._id.toString(), 'millstory-bangalore', 'flour')
  console.log(`Job created: ${job._id}`)
  console.log('28 tasks created')
  process.exit(0)
}

seed()
