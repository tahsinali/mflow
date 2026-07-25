import 'dotenv/config'
import mongoose from 'mongoose'
import ComplianceLog from './models/ComplianceLog'
import Incident from './models/Incident'

// One-off: move legacy incident REPORTS (ComplianceLog with isIncident:true) into the new Incident
// collection so they show in the Incidents register. Old incidents had no action/lifecycle — they
// were just reports routed to a verifier for a pass/fail acknowledgement — so we map their verifyState
// onto the closest new terminal/state:
//   awaiting / not_required → 'reported'  (still needs triage)
//   passed                  → 'approved'  (reviewed, acknowledged)
//   failed                  → 'dismissed' (reviewed, no action needed — matches the old semantics)
//
// Idempotent: keyed on `legacyLogId` (unique+sparse), so re-running skips already-migrated logs.
// The source ComplianceLog is left untouched (audit trail). Scope by orgId via `--org=<slug>`; omit
// to migrate all orgs. Run: cd backend && npx ts-node src/migrate-incidents.ts [--org=millstory-bangalore]

function statusFor(verifyState: string): 'reported' | 'approved' | 'dismissed' {
  if (verifyState === 'passed') return 'approved'
  if (verifyState === 'failed') return 'dismissed'
  return 'reported'
}

async function main() {
  const orgArg = process.argv.find(a => a.startsWith('--org='))
  const orgId = orgArg ? orgArg.slice('--org='.length) : null
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI not set')
  await mongoose.connect(uri, process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : undefined)
  console.log(`Connected. Migrating legacy incident reports${orgId ? ` for org ${orgId}` : ' (all orgs)'}…`)

  const q: any = { isIncident: true }
  if (orgId) q.orgId = orgId
  const logs = await ComplianceLog.find(q).lean()
  console.log(`Found ${logs.length} legacy incident log(s).`)

  let created = 0, skipped = 0
  for (const l of logs as any[]) {
    const already = await Incident.findOne({ legacyLogId: l._id }).select('_id').lean()
    if (already) { skipped++; continue }
    const at = l.performedAt || l.createdAt || new Date()
    const timeline: any[] = [{ event: 'reported', by: l.performedBy || '', byName: l.performedByName || '', at }]
    const status = statusFor(l.verifyState)
    if (status === 'approved') timeline.push({ event: 'approved', by: l.verifiedBy || '', byName: l.verifiedByName || '', at: l.verifiedAt || at, note: 'Migrated: acknowledged' })
    if (status === 'dismissed') timeline.push({ event: 'triaged_dismissed', by: l.verifiedBy || '', byName: l.verifiedByName || '', at: l.verifiedAt || at, note: l.failReason || 'Migrated: no action needed' })
    try {
      await Incident.create({
        orgId: l.orgId,
        type: l.type,
        status,
        reportedBy: l.performedBy || l.createdBy || 'migrated',
        reportedByName: l.performedByName || '',
        reportedAt: at,
        location: l.incident?.location || l.target || '',
        urgency: l.incident?.urgency && ['note', 'attention', 'stop_work'].includes(l.incident.urgency) ? l.incident.urgency : 'attention',
        notes: l.notes || '',
        photos: Array.isArray(l.photos) ? l.photos : [],
        dismissReason: status === 'dismissed' ? (l.failReason || '') : '',
        timeline,
        legacyLogId: l._id,
        isTest: !!l.isTest,
        createdBy: l.createdBy || l.performedBy || 'migrated',
      })
      created++
    } catch (e: any) {
      if (e?.code === 11000) { skipped++; continue }  // raced/duplicate — fine
      console.error(`Failed for log ${l._id}:`, e?.message)
    }
  }
  console.log(`Done. Created ${created}, skipped ${skipped}.`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
