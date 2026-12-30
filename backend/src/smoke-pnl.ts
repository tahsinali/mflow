import 'dotenv/config'
import { connectDB } from './db'
import { computePnlReport } from './services/pnl'

// READ-ONLY smoke: run the detailed MIS (per-channel P&L waterfall) against real data and print the
// itemized statement so it can be eyeballed for sanity. Writes nothing. Run:
//   MONGODB_DB=mflow npx ts-node src/smoke-pnl.ts millstory-bangalore 2026-08
async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  const month = process.argv[3] || new Date().toISOString().slice(0, 7)
  await connectDB()

  const pnl = await computePnlReport(orgId, month, null)
  console.log(`\n=== Detailed P&L — ${orgId} ${month} ===`)
  console.log(`channels: ${pnl.channels.map(c => `${c.name}(${c.key})`).join(', ') || '(none)'}`)
  console.log(`revenue combined: ₹${pnl.revenue.combined.toLocaleString('en-IN')}   bankStatements=${pnl.staffPay.statementsFound}`)
  console.log('line                       combined      % rev')
  for (const l of pnl.lines) {
    const pad = (l.kind === 'subtotal' ? '▸ ' : '  ') + l.label
    console.log(`${pad.padEnd(26)} ${('₹' + l.combined.toLocaleString('en-IN')).padStart(13)}  ${l.pct.toFixed(1).padStart(6)}%`)
  }

  const pnlEbitda = pnl.lines.find(l => l.key === 'ebitda')!.combined
  console.log(`\nMIS combined EBITDA:    ₹${pnlEbitda.toLocaleString('en-IN')}`)
  console.log(`(expense lines are ₹0 until misLine is seeded via migrate-misline.ts — raw/packing/labour/revenue are live)`)
  process.exit(0)
}
run()
