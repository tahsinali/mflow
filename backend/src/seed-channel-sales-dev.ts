// Loads the sample FirstClub MTD exports into the LOCAL dev DB so the Channel Sales page has
// something real to render while verifying the UI. Dev-only: it refuses to run against the prod
// database name. Safe to re-run — ingest is idempotent by design.
import mongoose from 'mongoose'
import dotenv from 'dotenv'
import { readFileSync } from 'fs'
import { join } from 'path'
dotenv.config()
import { ingestChannelSalesCsv } from './services/channelSalesIngest'

const ORG = process.env.SEED_ORG || 'millstory-bangalore'

;(async () => {
  const uri = (process.env.MONGODB_URI || '').replace('/mflow?', '/mflow_dev?')
  if (!/\/mflow_dev\?/.test(uri)) throw new Error('refusing to seed: not the dev database')
  await mongoose.connect(uri)
  for (const f of ['firstclub-mtd-partial.csv', 'firstclub-mtd-full.csv']) {
    const csv = readFileSync(join(__dirname, 'test/fixtures', f), 'utf8')
    const r = await ingestChannelSalesCsv(ORG, 'firstclub', csv, f)
    console.log(`${f}: +${r.inserted} new, =${r.unchanged} already had, ~${r.updated} restated`)
  }
  await mongoose.disconnect()
})()
