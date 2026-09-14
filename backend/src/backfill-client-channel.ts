import 'dotenv/config'
import mongoose from 'mongoose'
import ClientTerms from './models/ClientTerms'
import Challan from './models/Challan'

// Tag each B2B client (by GSTIN) with its sales channel for the B2B Billing register. Suggests from the
// client's legal name — FirstClub → firstclub, Moksh/NOICE → noice, Zomato Hyperpure/Blinkit → blinkit — and
// only fills clients whose channel is still unset (an operator's choice in Client Setup is never overwritten).
// Unmatched clients are listed so they can be tagged by hand in Client Setup.
//
// DRY-RUN BY DEFAULT — pass --commit to write.
//   MONGODB_DB=mflow-dev npx ts-node src/backfill-client-channel.ts
//   MONGODB_DB=mflow-dev npx ts-node src/backfill-client-channel.ts --commit
//   Options: --org=<slug> (default millstory-bangalore)

const args = process.argv.slice(2)
const COMMIT = args.includes('--commit')
const ORG = (args.find(a => a.startsWith('--org='))?.split('=')[1]) || 'millstory-bangalore'

export function suggestChannel(name: string | null | undefined): 'firstclub' | 'noice' | 'blinkit' | null {
  const n = String(name ?? '')
  if (/first\s*club/i.test(n)) return 'firstclub'
  if (/moksh|noice/i.test(n)) return 'noice'
  if (/hyperpure|zomato|blinkit/i.test(n)) return 'blinkit'
  return null
}

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI not set')
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`db "${mongoose.connection.name}" · org ${ORG} · ${COMMIT ? 'COMMIT' : 'DRY-RUN'}`)

  const [terms, challans] = await Promise.all([
    ClientTerms.find({ orgId: ORG }).lean() as Promise<any[]>,
    Challan.find({ orgId: ORG }).select('clientGstin clientName').lean() as Promise<any[]>,
  ])
  const names = new Map<string, string>()
  for (const c of challans) if (c.clientGstin && !names.has(c.clientGstin)) names.set(c.clientGstin, c.clientName ?? '')
  for (const t of terms) if (t.clientName) names.set(t.clientGstin, t.clientName)
  const termBy = new Map(terms.map(t => [t.clientGstin, t]))

  let set = 0
  for (const [gstin, name] of [...names].sort((a, b) => a[1].localeCompare(b[1]))) {
    const current = termBy.get(gstin)?.channel ?? null
    const suggestion = suggestChannel(name)
    const label = `${name || '(no name)'} · ${gstin}`
    if (current) { console.log(`  keep     ${current.padEnd(9)} ${label}`); continue }
    if (!suggestion) { console.log(`  UNTAGGED           ${label}  ← tag by hand in Client Setup`); continue }
    console.log(`  ${COMMIT ? 'set ' : 'would'}    ${suggestion.padEnd(9)} ${label}`)
    if (COMMIT) {
      await ClientTerms.findOneAndUpdate(
        { orgId: ORG, clientGstin: gstin },
        { $set: { channel: suggestion }, $setOnInsert: { clientName: name || undefined, createdBy: 'backfill-client-channel' } },
        { upsert: true },
      )
    }
    set++
  }
  console.log(`\n${COMMIT ? 'tagged' : 'would tag'} ${set} client(s).${COMMIT ? '' : ' Re-run with --commit to apply.'}`)
  await mongoose.disconnect()
}

if (require.main === module) main().catch(async e => { console.error(e); await mongoose.disconnect(); process.exit(1) })
