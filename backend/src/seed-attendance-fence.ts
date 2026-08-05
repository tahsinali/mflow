import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'

/**
 * Set the geo-fence for attendance punching.
 *   npx ts-node src/seed-attendance-fence.ts [orgSlug]
 *
 * The centre is the MillStory mill ENTRY GATE — where people physically stand to punch — supplied
 * by Shobhit on 2026-08-05. Deliberately not the Google Maps place pin (~85 m away) and above all
 * not a Maps URL's `@lat,lng`, which is the camera centre and sat ~279 m off in the URL this came
 * from. Centring on the gate is what minimises false-'outside' verdicts.
 *
 * Idempotent: re-running writes the same values. Prints the previous config first so the change is
 * reversible by hand.
 */

const ORG_ID = process.argv[2] || 'millstory-bangalore'

const FENCE = {
  enabled: true,
  lat: 12.879658,
  lng: 77.739229,
  radiusM: 200,          // generous — a metal-roofed mill gives 50–200 m of GPS error
  minAccuracyM: 500,     // a vaguer fix is 'unknown', never 'outside'
  shiftStartMinutes: 9 * 60,
  shiftEndMinutes: 18 * 60,
  arrivalGraceMinutes: 15,
  otThresholdMinutes: 30,
  // Hard enforcement, on at Tahsin's request 2026-08-05: a punch confirmed outside the fence is
  // refused. `requireLocation` stays off so a worker whose GPS fails indoors is not locked out —
  // that costs a loophole (location off ⇒ punch allowed as 'unknown'), consciously accepted.
  enforceRadius: true,
  requireLocation: false,
  absenceDivisor: 26,    // Phase 2 pay inputs — nothing reads them yet
  otMultiplier: 1.5,
}

async function seed() {
  await connectDB()

  const before = await Organization.findOne({ slug: ORG_ID }).select('settings.attendance name').lean() as any
  if (!before) {
    console.error(`✗ No org with slug '${ORG_ID}'. Pass the right slug as an argument.`)
    process.exit(1)
  }
  console.log(`Org: ${before.name} (${ORG_ID})`)
  console.log('Before:', JSON.stringify(before.settings?.attendance ?? null))

  await Organization.updateOne({ slug: ORG_ID }, { $set: { 'settings.attendance': FENCE } })

  const after = await Organization.findOne({ slug: ORG_ID }).select('settings.attendance').lean() as any
  console.log('After: ', JSON.stringify(after.settings?.attendance))
  console.log(`\n✅ Fence set: ${FENCE.lat}, ${FENCE.lng} @ ${FENCE.radiusM} m — punching is live.`)
  process.exit(0)
}

seed().catch(err => { console.error(err); process.exit(1) })
