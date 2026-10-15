// Local demo data for the Task Planner (verifier-ui). Refuses anything but the local dev DB.
//   npx ts-node src/seed-task-planner-demo.ts            seed
//   npx ts-node src/seed-task-planner-demo.ts --purge    remove exactly what this created
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import User from './models/User'
import WorkerWage from './models/WorkerWage'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import { plannerToday } from './services/plannerBoard'
import { shiftDate } from './services/attendanceCalendar'

const ORG = process.env.SEED_ORG ?? 'millstory-bangalore'
const TAG = 'TP-DEMO'
const at13IST = (date: string) => new Date(`${date}T07:30:00Z`)

async function main() {
  await connectDB()
  // Check the database actually connected to: local .env names it via MONGODB_DB, not the URI.
  if (mongoose.connection.name !== 'mflow_dev') throw new Error(`refusing: connected to "${mongoose.connection.name}", not the local mflow_dev database`)
  const uids = (await User.find({ orgId: ORG, email: /@tp-demo\.local$/ }).select('firebaseUid').lean()).map(u => u.firebaseUid)
  const skus = ['MS-TPDEMO-RAGI-PANCAKE-250G', 'MS-TPDEMO-SHARBATI-1KG', 'MS-TPDEMO-JOWAR-500G']
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG, poNumber: new RegExp(`^${TAG}`) }),
    ClientSkuMapping.deleteMany({ orgId: ORG, clientSku: new RegExp(`^${TAG}`) }),
    WorkerWage.deleteMany({ orgId: ORG, userId: { $in: uids } }),
    User.deleteMany({ orgId: ORG, email: /@tp-demo\.local$/ }),
    PlannerProduct.deleteMany({ orgId: ORG, ourSku: { $in: skus } }),
    PlanCell.deleteMany({ orgId: ORG, ourSku: { $in: skus } }),
  ])
  if (process.argv.includes('--purge')) { console.log('purged'); return }

  const { today } = await plannerToday(ORG)
  const people = ['Ramesh', 'Sunita', 'Imran', 'Lakshmi', 'Prakash', 'Deepa']
  for (const [i, name] of people.entries()) {
    const uid = `tp-demo-${i}`
    await User.create({ orgId: ORG, firebaseUid: uid, email: `${name.toLowerCase()}@tp-demo.local`, displayName: `${name} (demo)`, roles: ['packer'], joinedOn: new Date('2026-01-01') })
    await WorkerWage.create({ orgId: ORG, userId: uid, effectiveMonth: '2026-01', createdBy: 'seed' })
  }
  const map = (gstin: string, client: string, sku: string, ourSku: string | null, label: string, grams: number) =>
    ClientSkuMapping.create({ orgId: ORG, clientGstin: gstin, clientName: client, clientSku: `${TAG}-${sku}`, ourSku, productLabel: label, packSizeGrams: grams, status: 'confirmed' })
  await map('29TPDEMO0000A1Z1', 'Blinkit', 'B1', skus[0], 'Ragi Pancake Mix 250g', 250)
  await map('29TPDEMO1111B1Z1', 'FirstClub', 'F1', skus[0], 'Ragi Pancake Mix 250g', 250)
  await map('29TPDEMO1111B1Z1', 'FirstClub', 'F2', skus[1], 'Sharbati Atta 1kg', 1000)
  await map('29TPDEMO0000A1Z1', 'Blinkit', 'B3', skus[2], 'Jowar Flour 500g', 500)
  await map('29TPDEMO0000A1Z1', 'Blinkit', 'B9', null, 'Unmapped Masala 100g', 100)
  const so = (n: number, gstin: string, client: string, due: string, lines: [string, number][]) => PoDraft.create({
    orgId: ORG, poNumber: `${TAG}-${n}`, clientName: client, clientGstin: gstin, status: n % 2 ? 'review' : 'created', createdBy: 'seed',
    dispatchTargetDate: at13IST(due), lines: lines.map(([sku, qty]) => ({ clientSku: `${TAG}-${sku}`, qty })),
  })
  await so(1, '29TPDEMO0000A1Z1', 'Blinkit', shiftDate(today, -1), [['B1', 200]])              // overdue
  await so(2, '29TPDEMO1111B1Z1', 'FirstClub', shiftDate(today, 1), [['F1', 400], ['F2', 240]])
  await so(3, '29TPDEMO0000A1Z1', 'Blinkit', shiftDate(today, 2), [['B3', 300], ['B9', 50]])   // due soon, unplanned + unmapped
  console.log(`seeded ${ORG}: 3 SOs, 6 demo workers, today=${today}. Open /task-planner.`)
}
main().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => mongoose.disconnect())
