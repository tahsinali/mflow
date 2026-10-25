import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import { backfillSheetPayments } from './services/payments'

// One-off (B2B payments spec D17): the old invoice sheet's received columns become confirmed 'sheet' payments, so every
// invoice reads its payment from one place and a later advice / bank credit with the same UTR is recognised as
// already recorded. Idempotent. Dry run by default; --apply writes.
//   cd backend && MONGODB_DB=mflow npx ts-node src/backfill-sheet-payments.ts [--apply] [--org millstory-bangalore]
;(async () => {
  const apply = process.argv.includes('--apply')
  const i = process.argv.indexOf('--org')
  const org = i > 0 ? process.argv[i + 1] : 'millstory-bangalore'
  await connectDB()
  const r = await backfillSheetPayments(org, apply)
  console.log(`${apply ? 'APPLIED' : 'DRY RUN'} for ${org}: ${r.payments} payment(s), ${r.lines} invoice line(s); ${r.skippedExisting} UTR(s) already recorded; ${r.noAmount} with no amount`)
  await mongoose.disconnect()
})().catch(e => { console.error(e); process.exit(1) })
