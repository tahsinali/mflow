import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { createTasksForJob } from './services/taskEngine'

// Batch of fresh test jobs (each starts at Grain Inspection with the full workflow) to
// exercise the multi-job queue + deadline/urgency sorting. First six due next Monday
// (FirstClub), last three due today (Swiggy NOICE). Deadlines are computed relative to
// "now" so they stay correct whenever this is run.
const ORG = 'millstory-bangalore'

interface Spec { product: string; grainVariety: string; packSizeGrams: number; targetUnits: number; client: string; due: 'monday' | 'today' }

const JOBS: Spec[] = [
  // Due next Monday — FirstClub
  { product: 'Sharbati 1kg',   grainVariety: 'sharbati',   packSizeGrams: 1000, targetUnits: 500,  client: 'FirstClub',    due: 'monday' },
  { product: 'Sharbati 5kg',   grainVariety: 'sharbati',   packSizeGrams: 5000, targetUnits: 120,  client: 'FirstClub',    due: 'monday' },
  { product: 'Ragi 1kg',       grainVariety: 'ragi',       packSizeGrams: 1000, targetUnits: 800,  client: 'FirstClub',    due: 'monday' },
  { product: 'Multigrain 1kg', grainVariety: 'multigrain', packSizeGrams: 1000, targetUnits: 600,  client: 'FirstClub',    due: 'monday' },
  { product: 'Multigrain 5kg', grainVariety: 'multigrain', packSizeGrams: 5000, targetUnits: 100,  client: 'FirstClub',    due: 'monday' },
  { product: 'Khapli 1kg',     grainVariety: 'khapli',     packSizeGrams: 1000, targetUnits: 300,  client: 'FirstClub',    due: 'monday' },
  // Due today — Swiggy NOICE (product: Sharbati)
  { product: 'Sharbati 400g',  grainVariety: 'sharbati',   packSizeGrams: 400,  targetUnits: 1000, client: 'Swiggy NOICE', due: 'today' },
  { product: 'Sharbati 1kg',   grainVariety: 'sharbati',   packSizeGrams: 1000, targetUnits: 400,  client: 'Swiggy NOICE', due: 'today' },
  { product: 'Sharbati 5kg',   grainVariety: 'sharbati',   packSizeGrams: 5000, targetUnits: 80,   client: 'Swiggy NOICE', due: 'today' },
]

async function seed() {
  await connectDB()

  const now = new Date()
  const todayDeadline = new Date(now); todayDeadline.setHours(18, 0, 0, 0)
  const nextMonday = new Date(now)
  const daysUntilMonday = ((1 - now.getDay() + 7) % 7) || 7 // next Monday (never today)
  nextMonday.setDate(now.getDate() + daysUntilMonday); nextMonday.setHours(9, 0, 0, 0)
  const expiry = new Date(now.getTime() + 180 * 24 * 60 * 60 * 1000)

  for (const s of JOBS) {
    const job = await ProductionJob.create({
      orgId: ORG,
      product: s.product,
      productCategory: 'flour',
      qty: (s.targetUnits * s.packSizeGrams) / 1000, // kg
      unit: 'kg',
      deliveryDeadline: s.due === 'today' ? todayDeadline : nextMonday,
      expiryDate: expiry,
      clientName: s.client,
      grainVariety: s.grainVariety,
      packSizeGrams: s.packSizeGrams,
      targetUnits: s.targetUnits,
      packForm: 'pouch',
      isTest: true,
      createdBy: 'seed-script',
    })
    const tasks = await createTasksForJob(job._id.toString(), ORG, 'flour')
    console.log(`${s.product.padEnd(16)} ${s.client.padEnd(14)} due ${s.due.padEnd(7)} — ${tasks.length} tasks (${job._id})`)
  }

  console.log(`\nSeeded ${JOBS.length} jobs. Next Monday = ${nextMonday.toDateString()}; today = ${todayDeadline.toDateString()}.`)
  process.exit(0)
}

seed()
