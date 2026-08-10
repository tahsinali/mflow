import 'dotenv/config'
import { connectDB } from './db'
import { computePnlReport } from './services/pnl'
import { computeMisReport } from './services/mis'

// READ-ONLY smoke: run the detailed P&L against real data and show it reconciles structurally
// against the existing CM MIS. Writes nothing. Run:
//   MONGODB_DB=mflow npx ts-node src/smoke-pnl.ts millstory-bangalore 2026-08
async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  const month = process.argv[3] || new Date().toISOString().slice(0, 7)
  await connectDB()

  const pnl = await computePnlReport(orgId, month, null)
  console.log(`\n=== Detailed P&L — ${orgId} ${month} ===`)
  console.log(`channels: ${pnl.channels.map(c => `${c.name}(${c.key})`).join(', ') || '(none)'}`)
  console.log(`revenue combined: ₹${pnl.revenue.combined.toLocaleString('en-IN')}   labourSource=${pnl.labourSource}`)
  console.log('line                       combined      % rev')
  for (const l of pnl.lines) {
    const pad = (l.kind === 'subtotal' ? '▸ ' : '  ') + l.label
    console.log(`${pad.padEnd(26)} ${('₹' + l.combined.toLocaleString('en-IN')).padStart(13)}  ${l.pct.toFixed(1).padStart(6)}%`)
  }

  const mis = await computeMisReport(orgId, month)
  const pnlEbitda = pnl.lines.find(l => l.key === 'ebitda')!.combined
  console.log(`\nCM MIS company EBITDA:  ₹${mis.company.ebitda.toLocaleString('en-IN')}`)
  console.log(`P&L combined EBITDA:    ₹${pnlEbitda.toLocaleString('en-IN')}`)
  console.log(`(expense lines are ₹0 until misLine is seeded via migrate-misline.ts — raw/packing/labour/revenue are live)`)
  process.exit(0)
}
run()
