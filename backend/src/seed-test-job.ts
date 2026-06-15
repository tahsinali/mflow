import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Driver from './models/Driver'
import Truck from './models/Truck'
import { createTasksForJob } from './services/taskEngine'

// Client list — kept as a constant until the job-creation module manages it.
const CLIENTS = ['FirstClub', 'Blinkit Gourmet', 'Swiggy NOICE']
const ORG = 'millstory-bangalore'

async function seed() {
  await connectDB()

  // Driver/truck registry for the dispatch dropdowns (upsert so reseeding is idempotent).
  await Driver.findOneAndUpdate({ orgId: ORG, name: 'Suresh K' }, { $setOnInsert: { phone: '98450 12345', createdBy: 'seed-script' } }, { upsert: true })
  await Driver.findOneAndUpdate({ orgId: ORG, name: 'Manjunath' }, { $setOnInsert: { phone: '99001 22334', createdBy: 'seed-script' } }, { upsert: true })
  await Truck.findOneAndUpdate({ orgId: ORG, plate: 'KA-01-AB-1234' }, { $setOnInsert: { insuranceNo: 'INS-88210', createdBy: 'seed-script' } }, { upsert: true })
  await Truck.findOneAndUpdate({ orgId: ORG, plate: 'KA-05-CD-9911' }, { $setOnInsert: { insuranceNo: 'INS-77321', createdBy: 'seed-script' } }, { upsert: true })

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
