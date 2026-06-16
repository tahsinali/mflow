import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { createTasksForJob } from './services/taskEngine'

// Batch of fresh test jobs (each starts at Grain Inspection with the full workflow) to
// exercise the multi-job queue + deadline/urgency sorting. First six due next Monday
// (FirstClub), last three due today (Swiggy NOICE). Deadlines are computed relative to
// "now" so they stay correct whenever this is run.
const ORG = 'millstory-bangalore'

type Due = 'today' | 'tomorrow' | 'plus2' | 'monday'
interface Spec { product: string; grainVariety: string; packSizeGrams: number; targetUnits: number; client: string; due: Due }

const JOBS: Spec[] = [
  // Due next Monday — FirstClub (far-future → "coming up" bucket for sharbati/multigrain)
  { product: 'Sharbati 1kg',   grainVariety: 'sharbati',   packSizeGrams: 1000, targetUnits: 500,  client: 'FirstClub',    due: 'monday' },
  { product: 'Sharbati 5kg',   grainVariety: 'sharbati',   packSizeGrams: 5000, targetUnits: 120,  client: 'FirstClub',    due: 'monday' },
  { product: 'Ragi 1kg',       grainVariety: 'ragi',       packSizeGrams: 1000, targetUnits: 800,  client: 'FirstClub',    due: 'monday' },
  { product: 'Multigrain 1kg', grainVariety: 'multigrain', packSizeGrams: 1000, targetUnits: 600,  client: 'FirstClub',    due: 'monday' },
  { product: 'Multigrain 5kg', grainVariety: 'multigrain', packSizeGrams: 5000, targetUnits: 100,  client: 'FirstClub',    due: 'monday' },
  { product: 'Khapli 1kg',     grainVariety: 'khapli',     packSizeGrams: 1000, targetUnits: 300,  client: 'FirstClub',    due: 'monday' },
  // Swiggy NOICE Sharbati — spread across today/tomorrow/+2 to exercise the day-split chips
  { product: 'Sharbati 400g',  grainVariety: 'sharbati',   packSizeGrams: 400,  targetUnits: 1000, client: 'Swiggy NOICE', due: 'today' },
  { product: 'Sharbati 1kg',   grainVariety: 'sharbati',   packSizeGrams: 1000, targetUnits: 400,  client: 'Swiggy NOICE', due: 'tomorrow' },
  { product: 'Sharbati 5kg',   grainVariety: 'sharbati',   packSizeGrams: 5000, targetUnits: 80,   client: 'Swiggy NOICE', due: 'plus2' },
]

async function seed() {
  await connectDB()

  const now = new Date()
  const atHour = (d: Date, h: number) => { const x = new Date(d); x.setHours(h, 0, 0, 0); return x }
  const plusDays = (n: number) => { const x = new Date(now); x.setDate(now.getDate() + n); return x }
  const todayDeadline = atHour(now, 18)
  const tomorrowDeadline = atHour(plusDays(1), 18)
  const plus2Deadline = atHour(plusDays(2), 18)
  const daysUntilMonday = ((1 - now.getDay() + 7) % 7) || 7 // next Monday (never today)
  const nextMonday = atHour(plusDays(daysUntilMonday), 9)
  const deadlineFor: Record<Due, Date> = {
    today: todayDeadline, tomorrow: tomorrowDeadline, plus2: plus2Deadline, monday: nextMonday,
  }
  const expiry = new Date(now.getTime() + 180 * 24 * 60 * 60 * 1000)

  for (const s of JOBS) {
    const job = await ProductionJob.create({
      orgId: ORG,
      product: s.product,
      productCategory: 'flour',
      qty: (s.targetUnits * s.packSizeGrams) / 1000, // kg
      unit: 'kg',
      deliveryDeadline: deadlineFor[s.due],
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
