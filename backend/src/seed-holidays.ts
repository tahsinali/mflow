import mongoose from 'mongoose'
import dotenv from 'dotenv'
import Organization from './models/Organization'
import ConfigAuditLog from './models/ConfigAuditLog'

dotenv.config()

const ORG = process.argv[2] || 'millstory-bangalore'

// 2026 India public-holiday calendar (Karnataka/Bangalore-relevant). Fixed-date holidays are
// reliable; movable festival dates (Holi, Eid, Diwali, Dussehra, …) are best-2026-estimates and
// should be reconfirmed against the official gazette. Edit/prune in /admin once seeded.
const HOLIDAYS_2026: { date: string; label: string }[] = [
  { date: '2026-01-01', label: "New Year's Day" },
  { date: '2026-01-14', label: 'Makar Sankranti / Pongal' },
  { date: '2026-01-26', label: 'Republic Day (national)' },
  { date: '2026-03-03', label: 'Holi (≈)' },
  { date: '2026-03-19', label: 'Ugadi (≈)' },
  { date: '2026-03-20', label: 'Eid-ul-Fitr / Ramzan (≈)' },
  { date: '2026-03-26', label: 'Ram Navami (≈)' },
  { date: '2026-04-03', label: 'Good Friday (≈)' },
  { date: '2026-04-14', label: 'Dr. Ambedkar Jayanti' },
  { date: '2026-05-01', label: 'May Day / Labour Day' },
  { date: '2026-05-27', label: 'Bakrid / Eid-ul-Adha (≈)' },
  { date: '2026-08-15', label: 'Independence Day (national)' },
  { date: '2026-08-26', label: 'Onam (≈)' },
  { date: '2026-09-04', label: 'Janmashtami (≈)' },
  { date: '2026-09-14', label: 'Ganesh Chaturthi (≈)' },
  { date: '2026-10-02', label: 'Gandhi Jayanti (national)' },
  { date: '2026-10-20', label: 'Dussehra / Vijayadashami (≈)' },
  { date: '2026-11-01', label: 'Karnataka Rajyotsava' },
  { date: '2026-11-08', label: 'Diwali / Deepavali (≈)' },
  { date: '2026-11-24', label: 'Guru Nanak Jayanti (≈)' },
  { date: '2026-12-25', label: 'Christmas' },
]

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)
  const org = await Organization.findOne({ slug: ORG })
  if (!org) throw new Error(`Org not found: ${ORG}`)

  const old = (org.get('settings')?.holidays as string[]) ?? []
  const dates = HOLIDAYS_2026.map((h) => h.date)

  await Organization.findOneAndUpdate({ slug: ORG }, { $set: { 'settings.holidays': dates } })
  await ConfigAuditLog.create({
    orgId: ORG, scope: 'org_settings', param: 'holidays',
    oldValue: JSON.stringify(old), newValue: JSON.stringify(dates), changedBy: 'seed-holidays-script',
  })

  console.log(`Seeded ${dates.length} holidays for ${ORG}:`)
  for (const h of HOLIDAYS_2026) console.log(`  ${h.date}  ${h.label}`)
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
