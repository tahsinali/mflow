// One-off: packing materials are always counted in pieces, so normalise any legacy g/kg (etc.) unit
// to 'pcs'. Prints a before/after summary and the rows it changes. Quantities are unaffected — this
// only relabels the unit field.
//
// Dry run:  MONGODB_DB=mflow npx ts-node src/migrate-material-units-pcs.ts
// Apply:    MONGODB_DB=mflow npx ts-node src/migrate-material-units-pcs.ts --apply
import 'dotenv/config'
import mongoose from 'mongoose'
import PackingMaterial from './models/PackingMaterial'

async function main() {
  const apply = process.argv.includes('--apply')
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB || 'mflow' })
  console.log(`connected → db "${mongoose.connection.name}"  (${apply ? 'APPLY' : 'DRY RUN'})`)

  const targets = await PackingMaterial.find({ unit: { $ne: 'pcs' } })
    .select('orgId name category unit active').lean()

  console.log(`\n${targets.length} packing material(s) with a non-'pcs' unit:`)
  for (const m of targets) {
    console.log(`  [${m.unit} → pcs] ${m.name} · ${m.category} · ${m.orgId}${m.active === false ? ' (inactive)' : ''}`)
  }

  if (!targets.length) {
    console.log('\nNothing to change.')
  } else if (apply) {
    const res = await PackingMaterial.updateMany({ unit: { $ne: 'pcs' } }, { $set: { unit: 'pcs' } })
    console.log(`\nApplied. matched=${res.matchedCount} modified=${res.modifiedCount}`)
  } else {
    console.log('\nDRY RUN — re-run with --apply to write.')
  }

  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
