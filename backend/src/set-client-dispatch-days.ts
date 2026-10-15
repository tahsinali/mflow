// One-off (2026-10-15): seed Client Setup's "Dispatch: N days after PO date" with Tahsin's defaults —
// FirstClub 6, Blinkit 7, Hyperpure 7, Swiggy 3 — on every matching client row. Swiggy, NOICE and Moksh
// Enterprises are one client (names used interchangeably), so one 3-day rule covers all three names (each GSTIN / city).
// Only fills BLANK values, so it never overwrites a number someone already set in Client Setup.
// Clients are matched by name (channel tags don't separate Blinkit from Hyperpure, and Swiggy has none).
//
// Dry run by default. Usage:
//   MONGODB_DB=mflow npx ts-node src/set-client-dispatch-days.ts <orgId>           # preview
//   MONGODB_DB=mflow npx ts-node src/set-client-dispatch-days.ts <orgId> --apply   # write
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ClientTerms from './models/ClientTerms'

const RULES: [RegExp, number, string][] = [
  [/firstclub/i, 6, 'FirstClub'],
  [/hyperpure/i, 7, 'Hyperpure'],
  [/blink/i, 7, 'Blinkit'],
  [/swiggy|scootsy|instamart|moksh|noice/i, 3, 'Swiggy / NOICE / Moksh'],
]

async function main() {
  const orgId = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!orgId || orgId.startsWith('--')) throw new Error('usage: set-client-dispatch-days.ts <orgId> [--apply]')
  await connectDB()
  console.log(`db=${mongoose.connection.name} org=${orgId} mode=${apply ? 'APPLY' : 'dry-run'}`)
  const rows = await ClientTerms.find({ orgId }).sort({ clientName: 1 })
  for (const t of rows) {
    const name = `${t.get('clientName') ?? ''} ${t.get('shortName') ?? ''}`
    const rule = RULES.find(([re]) => re.test(name))
    const cur = t.get('dispatchDaysFromPoDate') as number | null
    const label = `${t.get('clientGstin')}  ${t.get('clientName')}`
    if (!rule) { console.log(`  —     ${label}  (no default; stays ${cur ?? 'blank'})`); continue }
    if (cur != null) { console.log(`  keep  ${label}  already ${cur}d`); continue }
    console.log(`  set   ${label}  → ${rule[1]}d (${rule[2]})`)
    if (apply) { t.set('dispatchDaysFromPoDate', rule[1]); await t.save() }
  }
  console.log(apply ? 'done' : 'dry run, nothing written')
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
