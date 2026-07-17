import 'dotenv/config'
import mongoose from 'mongoose'
import Challan from './models/Challan'
import MaterialPO from './models/MaterialPO'
import Vendor from './models/Vendor'
import Organization from './models/Organization'
import AccountEntry from './models/AccountEntry'
import ClientTerms from './models/ClientTerms'
import { challanDispatchedValue } from './services/grnReconcile'
import { computePoTotals } from './services/poTotals'
import {
  resolveTermsDays, dueFrom, upsertReceivableForChallan,
  upsertPayableCommittedForPo, markPayableDueForPo,
} from './services/accountEntries'

// Backfill the operational AR/AP ledger from historical source docs (dispatched challans, approved/
// received POs) that predate the Phase-2 generation hooks. DRY-RUN BY DEFAULT — pass --commit to
// write. Scope: --org=<slug> (default millstory-bangalore). Optional --since=YYYY-MM-DD limits by the
// source event date (dispatch date for AR; receipt/approval date for AP) so already-paid history can
// be excluded. Re-runnable: generation is an idempotent upsert keyed by (orgId, source.kind, id).
//
//   MONGODB_DB=mflow npx ts-node src/backfill-account-entries.ts              # dry-run, all orgs? no — default org
//   MONGODB_DB=mflow npx ts-node src/backfill-account-entries.ts --since=2026-05-01
//   MONGODB_DB=mflow npx ts-node src/backfill-account-entries.ts --commit --since=2026-05-01

const args = process.argv.slice(2)
const COMMIT = args.includes('--commit')
const ORG = (args.find(a => a.startsWith('--org='))?.split('=')[1]) || 'millstory-bangalore'
const SINCE_RAW = args.find(a => a.startsWith('--since='))?.split('=')[1]
const SINCE = SINCE_RAW ? new Date(SINCE_RAW + 'T00:00:00.000Z') : null

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const monthKey = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 7) : 'no-date')

// Dispatched challans (incl. reconciled/discrepancy — those were dispatched, then GRN'd).
const AR_CHALLAN_STATUSES = ['dispatched', 'reconciled', 'discrepancy']
// Approved-or-later POs. draft/pending are not yet committed; rejected POs are hard-deleted.
const AP_PO_STATUSES = ['approved', 'sent', 'partially_received', 'received', 'closed']

interface Bucket { count: number; amount: number; existing: number; fresh: number }
const emptyBucket = (): Bucket => ({ count: 0, amount: 0, existing: 0, fresh: 0 })
function add(map: Map<string, Bucket>, key: string, amount: number, alreadyExists: boolean) {
  const b = map.get(key) ?? emptyBucket()
  b.count++; b.amount += amount
  if (alreadyExists) b.existing++; else b.fresh++
  map.set(key, b)
}
function printByMonth(title: string, map: Map<string, Bucket>) {
  const keys = [...map.keys()].sort()
  let tc = 0, ta = 0, te = 0, tf = 0
  console.log(`\n${title}`)
  console.log('  month     count   fresh  exists   ₹ amount')
  for (const k of keys) {
    const b = map.get(k)!
    console.log(`  ${k.padEnd(9)} ${String(b.count).padStart(5)} ${String(b.fresh).padStart(6)} ${String(b.existing).padStart(6)}   ${rupees(b.amount)}`)
    tc += b.count; ta += b.amount; te += b.existing; tf += b.fresh
  }
  console.log(`  ${'TOTAL'.padEnd(9)} ${String(tc).padStart(5)} ${String(tf).padStart(6)} ${String(te).padStart(6)}   ${rupees(ta)}`)
}

async function main() {
  const uri = process.env.MONGODB_URI!
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`\nDB "${mongoose.connection.name}" · org "${ORG}" · ${COMMIT ? 'COMMIT (writing)' : 'DRY-RUN (no writes)'}${SINCE ? ` · since ${SINCE.toISOString().slice(0, 10)}` : ' · all-time'}`)

  const org = await Organization.findOne({ slug: ORG }).select('settings company').lean() as any
  if (!org) { console.error(`org ${ORG} not found`); process.exit(1) }
  const s = org.settings ?? {}
  const orgDefaults = { receivable: s.defaultReceivableTermsDays ?? 0, payable: s.defaultPayableTermsDays ?? 0 }
  const orgGstin = org.company?.gstin

  // Pre-load existing entries to distinguish fresh vs already-present without a query per doc.
  const existing = await AccountEntry.find({ orgId: ORG }).select('source.kind source.id status').lean()
  const existingIds = new Set(existing.map((e: any) => `${e.source?.kind}:${e.source?.id}`))
  const has = (kind: string, id: unknown) => existingIds.has(`${kind}:${id}`)

  // ── AR: dispatched challans ────────────────────────────────────────────────────────
  const arMap = new Map<string, Bucket>()
  const clientTerms = await ClientTerms.find({ orgId: ORG }).select('clientGstin paymentTermsDays').lean() as any[]
  const termByClient = new Map(clientTerms.map(t => [t.clientGstin, t.paymentTermsDays]))
  const challanQ: any = { orgId: ORG, status: { $in: AR_CHALLAN_STATUSES } }
  if (SINCE) challanQ.dispatchedAt = { $gte: SINCE }
  const challans = await Challan.find(challanQ).lean() as any[]
  let arWritten = 0
  for (const c of challans) {
    const amount = challanDispatchedValue(c.lines ?? [], c.gstMode ?? 'intra')
    add(arMap, monthKey(c.dispatchedAt), amount, has('challan', c._id))
    if (COMMIT && !has('challan', c._id)) { await upsertReceivableForChallan(ORG, c); arWritten++ }
  }

  // ── AP: approved / received POs ────────────────────────────────────────────────────
  const apCommitted = new Map<string, Bucket>()
  const apDue = new Map<string, Bucket>()
  const poQ: any = { orgId: ORG, status: { $in: AP_PO_STATUSES } }
  const pos = await MaterialPO.find(poQ).lean() as any[]
  const vendorIds = [...new Set(pos.map(p => String(p.vendorId)).filter(Boolean))]
  const vendors = await Vendor.find({ _id: { $in: vendorIds }, orgId: ORG }).select('gstin paymentTermsDays').lean() as any[]
  const vendorById = new Map(vendors.map(v => [String(v._id), v]))
  let apCommittedWritten = 0, apDueWritten = 0, closedNoReceipt = 0
  for (const po of pos) {
    const v = vendorById.get(String(po.vendorId))
    const lines = (po.lines ?? []).map((l: any) => ({ name: '', qty: l.qtyOrdered, unitCost: l.unitCost ?? l.estUnitCost, gstRate: l.gstRate }))
    const amount = computePoTotals(lines, orgGstin, v?.gstin).grandTotal
    // Fully received (or closed after receipt) → 'due'; else still 'committed'.
    const isDue = po.status === 'received' || (po.status === 'closed' && po.receivedAt)
    if (po.status === 'closed' && !po.receivedAt) closedNoReceipt++
    const eventDate = isDue ? po.receivedAt : (po.approvedAt ?? po.createdAt)
    if (SINCE && eventDate && new Date(eventDate) < SINCE) continue
    add(isDue ? apDue : apCommitted, monthKey(eventDate), amount, has('material_po', po._id))
    if (COMMIT && !has('material_po', po._id)) {
      if (isDue) { await markPayableDueForPo(ORG, po); apDueWritten++ }
      else { await upsertPayableCommittedForPo(ORG, po); apCommittedWritten++ }
    }
  }

  printByMonth(`AR — dispatched challans → receivables (${challans.length} source docs)`, arMap)
  printByMonth(`AP — received POs → payables DUE (open)`, apDue)
  printByMonth(`AP — approved-not-received POs → payables COMMITTED (pipeline)`, apCommitted)
  if (closedNoReceipt) console.log(`\n⚠️  ${closedNoReceipt} 'closed' PO(s) had no receivedAt → treated as COMMITTED (verify these aren't cancelled).`)

  if (COMMIT) {
    console.log(`\n✅ WROTE: ${arWritten} receivables · ${apDueWritten} payables-due · ${apCommittedWritten} payables-committed (existing entries skipped).`)
  } else {
    console.log(`\nDRY-RUN — nothing written. Re-run with --commit (and optionally --since=YYYY-MM-DD) to create the 'fresh' rows above.`)
  }
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
