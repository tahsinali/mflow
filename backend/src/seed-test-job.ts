import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { createTasksForJob } from './services/taskEngine'

// Client list — kept as a constant until the job-creation module manages it.
const CLIENTS = ['FirstClub', 'Blinkit Gourmet', 'Swiggy NOICE']
const ORG = 'millstory-bangalore'

async function seed() {
  await connectDB()

  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: 'millstory-bangalore',
    product: 'Ragi Flour',
    productCategory: 'flour',
    qty: 500,
    unit: 'kg',
    deliveryDeadline: new Date(now + 7 * 24 * 60 * 60 * 1000),
    expiryDate: new Date(now + 180 * 24 * 60 * 60 * 1000),
    clientName: CLIENTS[0],
    grainVariety: 'ragi',
    // Packing target (unit-based) — from the PO later; seeded for now.
    packSizeGrams: 500,
    targetUnits: 1000,
    packForm: 'pouch',
    createdBy: 'seed-script',
  })

  const tasks = await createTasksForJob(job._id.toString(), 'millstory-bangalore', 'flour')
  console.log(`Job created: ${job._id}`)
  console.log(`${tasks.length} tasks created`)
  process.exit(0)
}

seed()
