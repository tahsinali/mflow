// Loads FirstClub MTD export CSVs into the LIVE org. Idempotent by construction — the
// (saleDate, channelSku, city) key means re-running, or loading overlapping reports in any order,
// converges on the same totals. Pass file paths as arguments.
import mongoose from 'mongoose'
import dotenv from 'dotenv'
import { readFileSync } from 'fs'
dotenv.config()
import { ingestChannelSalesCsv } from './services/channelSalesIngest'
import ChannelSale from './models/ChannelSale'

const ORG = process.env.LOAD_ORG || 'millstory-bangalore'

;(async () => {
  const files = process.argv.slice(2)
  if (!files.length) throw new Error('usage: load-firstclub-prod.ts <csv> [csv...]')
  await mongoose.connect(process.env.MONGODB_URI!)
  for (const f of files) {
    const r = await ingestChannelSalesCsv(ORG, 'firstclub', readFileSync(f, 'utf8'), f.split('/').pop()!)
    console.log(`${f.split('/').pop()}: +${r.inserted} new · =${r.unchanged} already held · ~${r.updated} restated · ${r.rejected.length} skipped`)
    if (r.restatements.length) console.log('   restatements:', r.restatements.slice(0, 5))
  }
  const rows = await ChannelSale.find({ orgId: ORG, channel: 'firstclub' }).select('saleDate units gmv').lean() as any[]
  const ts = rows.map(r => new Date(r.saleDate).getTime())
  console.log(`\nORG ${ORG} now holds ${rows.length} rows · ${rows.reduce((s, r) => s + r.units, 0)} units · ₹${Math.round(rows.reduce((s, r) => s + r.gmv, 0)).toLocaleString('en-IN')} GMV`)
  console.log(`window ${new Date(Math.min(...ts)).toISOString().slice(0,10)} → ${new Date(Math.max(...ts)).toISOString().slice(0,10)}`)
  await mongoose.disconnect()
})()
