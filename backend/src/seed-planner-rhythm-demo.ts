// Local demo data for the Task Planner's weekly rhythm (verifier-ui). Refuses anything but the local dev DB.
//   npx ts-node src/seed-planner-rhythm-demo.ts            seed
//   npx ts-node src/seed-planner-rhythm-demo.ts --purge    remove exactly what this created
// Everything it creates is tagged: users @rh-demo.local, client SKUs / POs 'RH-DEMO…', our codes MS-RHDEMO-…,
// families / teams named '… (demo)'. The org's PlannerSettings row is left as is (defaults).
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import User from './models/User'
import WorkerWage from './models/WorkerWage'
import PlannerProduct from './models/PlannerProduct'
import PlannerFamily from './models/PlannerFamily'
import PlannerTeam from './models/PlannerTeam'
import RhythmSlot from './models/RhythmSlot'
import PlanCell from './models/PlanCell'
import PlanTask from './models/PlanTask'
import { plannerToday, buildPlanner } from './services/plannerBoard'
import { shiftDate } from './services/attendanceCalendar'

const ORG = process.env.SEED_ORG ?? 'millstory-bangalore'
const TAG = 'RH-DEMO'
const at13IST = (date: string) => new Date(`${date}T07:30:00Z`)

async function purge() {
  const users = await User.find({ orgId: ORG, email: /@rh-demo\.local$/ }).select('firebaseUid').lean()
  const uids = users.map(u => u.firebaseUid)
  const fams = (await PlannerFamily.find({ orgId: ORG, name: / \(demo\)$/ }).select('_id').lean()).map(f => String(f._id))
  const skuRe = /^MS-RHDEMO-/
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG, poNumber: new RegExp(`^${TAG}`) }),
    ClientSkuMapping.deleteMany({ orgId: ORG, clientSku: new RegExp(`^${TAG}`) }),
    WorkerWage.deleteMany({ orgId: ORG, userId: { $in: uids } }),
    User.deleteMany({ orgId: ORG, email: /@rh-demo\.local$/ }),
    PlannerProduct.deleteMany({ orgId: ORG, ourSku: skuRe }),
    PlanCell.deleteMany({ orgId: ORG, ourSku: skuRe }),
    PlanTask.deleteMany({ orgId: ORG, $or: [{ familyId: { $in: fams } }, { assignees: { $in: uids } }] }),
    RhythmSlot.deleteMany({ orgId: ORG, $or: [{ familyId: { $in: fams } }, { assignees: { $in: uids } }] }),
    PlannerFamily.deleteMany({ orgId: ORG, name: / \(demo\)$/ }),
    PlannerTeam.deleteMany({ orgId: ORG, name: / \(demo\)$/ }),
  ])
}

async function main() {
  await connectDB()
  if (mongoose.connection.name !== 'mflow_dev') throw new Error(`refusing: connected to "${mongoose.connection.name}", not the local mflow_dev database`)
  await purge()
  if (process.argv.includes('--purge')) { console.log('purged'); return }

  // People, with HR hours: Shobha works 7 h, Laxmi is off on Mondays, the rest 8 h; small items off on Sunday.
  const person = async (key: string, name: string, wage: Record<string, unknown>) => {
    const uid = `rh-demo-${key}`
    await User.create({ orgId: ORG, firebaseUid: uid, email: `${key}@rh-demo.local`, displayName: `${name} (demo)`, roles: ['packer'], joinedOn: new Date('2026-01-01') })
    await WorkerWage.create({ orgId: ORG, userId: uid, effectiveMonth: '2026-01', createdBy: 'seed', ...wage })
    return uid
  }
  const shobha = await person('shobha', 'Shobha', { dailyHours: 7, weeklyOffDay: 0 })
  const sangeeta = await person('sangeeta', 'Sangeeta', { dailyHours: 8, weeklyOffDay: 0 })
  const laxmi = await person('laxmi', 'Laxmi', { dailyHours: 8, weeklyOffDay: 1 })
  const mithun = await person('mithun', 'Mithun', { dailyHours: 8, weeklyOffDay: 3 })
  const bharat = await person('bharat', 'Bharat', { dailyHours: 8, weeklyOffDay: 4 })

  // Catalog: Breakfast (2 pancakes + chilla, 250 g), Spices (100 g), Flours (Sharbati 5 kg; NOICE on rolls).
  const maps: [string, string, string, string, number, boolean][] = [
    // client gstin, client sku, our code, label, pack g, on rolls
    ['RHDEMO-FC', 'RH-DEMO-FC-1', 'MS-RHDEMO-CLASSIC-250G', 'Classic pancake 250 g', 250, false],
    ['RHDEMO-FC', 'RH-DEMO-FC-2', 'MS-RHDEMO-CHOCO-250G', 'Choco pancake 250 g', 250, false],
    ['RHDEMO-FC', 'RH-DEMO-FC-3', 'MS-RHDEMO-RAGICHILLA-250G', 'Ragi chilla 250 g', 250, false],
    ['RHDEMO-FC', 'RH-DEMO-FC-4', 'MS-RHDEMO-TURMERIC-100G', 'Turmeric 100 g', 100, false],
    ['RHDEMO-FC', 'RH-DEMO-FC-5', 'MS-RHDEMO-SHARBATI-5KG', 'Sharbati atta 5 kg', 5000, false],
    ['RHDEMO-NOICE', 'RH-DEMO-NO-1', 'MS-RHDEMO-SHARBATI-5KG', 'Sharbati atta 5 kg', 5000, true],
  ]
  for (const [g, cs, our, label, size, rolls] of maps)
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: g, clientName: g === 'RHDEMO-FC' ? 'FirstClub (demo)' : 'NOICE (demo)', clientSku: cs, ourSku: our, productLabel: label, packSizeGrams: size, status: 'confirmed', onRolls: rolls })

  const { today } = await plannerToday(ORG)
  const due = shiftDate(today, 5)
  const po = (n: string, client: string, gstin: string, date: string, lines: [string, number, string, number][]) =>
    PoDraft.create({ orgId: ORG, clientName: client, clientGstin: gstin, status: 'review', createdBy: 'seed', poNumber: `${TAG}-${n}`,
      dispatchTargetDate: at13IST(date), lines: lines.map(([clientSku, qty, productLabel, packSizeGrams]) => ({ clientSku, qty, productLabel, packSizeGrams })) })
  await po('FC-1', 'FirstClub (demo)', 'RHDEMO-FC', due, [['RH-DEMO-FC-1', 2400, 'Classic pancake 250 g', 250], ['RH-DEMO-FC-2', 900, 'Choco pancake 250 g', 250],
    ['RH-DEMO-FC-3', 600, 'Ragi chilla 250 g', 250], ['RH-DEMO-FC-4', 2100, 'Turmeric 100 g', 100], ['RH-DEMO-FC-5', 300, 'Sharbati atta 5 kg', 5000]])
  await po('NO-1', 'NOICE (demo)', 'RHDEMO-NOICE', shiftDate(today, 3), [['RH-DEMO-NO-1', 1200, 'Sharbati atta 5 kg', 5000]])

  await buildPlanner(ORG)   // creates the planner rows, incl. MS-RHDEMO-SHARBATI-5KG~roll

  const small = await PlannerTeam.create({ orgId: ORG, name: 'Small items (demo)', members: [shobha, sangeeta, laxmi], hours: [0, 8, 8, 8, 8, 8, 8], sort: 0 })
  const flour = await PlannerTeam.create({ orgId: ORG, name: 'Flours (demo)', members: [mithun, bharat], hours: [8, 8, 8, 8, 8, 8, 8], sort: 1 })
  const breakfast = await PlannerFamily.create({ orgId: ORG, name: 'Breakfast (demo)', teamId: String(small._id), steps: ['stickering', 'batch_coding', 'mixing'], filling: 'hand', buyers: { raw: shobha, pack: laxmi }, sort: 0 })
  const spices = await PlannerFamily.create({ orgId: ORG, name: 'Spices (demo)', teamId: String(small._id), steps: ['stickering'], filling: 'small', rates: { hand_filling: 100 }, buyers: { raw: shobha, pack: laxmi }, sort: 1 })
  const flours = await PlannerFamily.create({ orgId: ORG, name: 'Flours (demo)', teamId: String(flour._id), steps: ['stickering', 'batch_coding'], filling: 'ffs', buyers: { raw: mithun, pack: bharat }, sort: 2 })
  const fam = (re: RegExp, f: any) => PlannerProduct.updateMany({ orgId: ORG, ourSku: re }, { $set: { familyId: String(f._id) } })
  await fam(/^MS-RHDEMO-(CLASSIC|CHOCO|RAGICHILLA)/, breakfast)
  await fam(/^MS-RHDEMO-TURMERIC/, spices)
  await fam(/^MS-RHDEMO-SHARBATI/, flours)

  // The rhythm, Mon–Sat for small items (weekday 0 = Sunday).
  const slot = (weekday: number, f: any, step: any, how: any, assignees: string[], hours: number) =>
    RhythmSlot.create({ orgId: ORG, weekday, kind: 'work', familyId: String(f._id), step, how, assignees, hours, updatedBy: 'seed' })
  for (const wd of [1, 2, 3, 4, 5, 6]) {
    await slot(wd, breakfast, 'stickering', 'hand', [laxmi], 2)
    await slot(wd, breakfast, 'batch_coding', 'hand', [laxmi], 1.5)
    await slot(wd, breakfast, 'mixing', 'hand', [shobha], 1)
    await slot(wd, breakfast, 'filling_casing', 'hand', [shobha, sangeeta], 4)
    await slot(wd, spices, 'stickering', 'hand', [laxmi], 2)
    await slot(wd, spices, 'filling_casing', 'small', [sangeeta], 3)
    await slot(wd, spices, 'filling_casing', 'hand', [laxmi], 2)
  }
  for (const wd of [0, 1, 2, 3, 4, 5, 6]) {
    await slot(wd, flours, 'filling_casing', 'ffs', [mithun], 6)
    await slot(wd, flours, 'stickering', 'hand', [bharat], 1)
    await slot(wd, flours, 'batch_coding', 'hand', [bharat], 1)
  }
  await RhythmSlot.create({ orgId: ORG, weekday: 6, kind: 'routine', task: 'Stock count, small items', assignees: [sangeeta], hours: 1, updatedBy: 'seed' })
  console.log(`seeded rhythm demo for ${ORG}: 5 people, 3 families, 2 teams, ${await RhythmSlot.countDocuments({ orgId: ORG, assignees: { $regex: '^rh-demo-' } })} slots; orders due ${shiftDate(today, 3)} / ${due}`)
}

main().then(() => mongoose.disconnect()).catch(e => { console.error(e); process.exit(1) })
