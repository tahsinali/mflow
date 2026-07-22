import 'dotenv/config'
import { connectDB } from './db'
import Challan from './models/Challan'
import { commitGrn } from './services/grnReceipt'

// One-time, idempotent, org-scoped fold of per-challan GRNs into per-PO GrnReceipts. Reads each challan's
// `grns[]` (or the legacy single `grn`), groups by (poNumber, clientGstin), and commits each upload through
// commitGrn — which dedupes by fileHash, so a re-run is a no-op. Legacy uploads carry no archived file
// (fileUrl stays null). Existing challan.grns/grnReconciliation are left in place (read-only legacy).
export async function migrateGrnToPo(orgId: string): Promise<{ challansScanned: number; grnsMigrated: number; posTouched: number; skipped: number }> {
  const challans = await Challan.find({ orgId, $or: [{ 'grns.0': { $exists: true } }, { 'grn.uploadedAt': { $exists: true } }] })
    .select('poNumbers clientGstin grns grn').lean()
  let grnsMigrated = 0
  let skipped = 0
  const posTouched = new Set<string>()
  for (const c of challans as any[]) {
    const fallbackPo = ((c.poNumbers as string[]) ?? [])[0]
    const clientGstin = c.clientGstin as string
    if (!clientGstin) { skipped++; console.warn(`migrateGrnToPo: skipping challan ${c._id} — no clientGstin`); continue }
    const uploads: any[] = ((c.grns as any[]) ?? []).slice()
    if (!uploads.length && c.grn?.uploadedAt) uploads.push({ uploadedAt: c.grn.uploadedAt, fileHash: c.grn.fileHash, parsedLines: c.grn.parsedLines ?? [] })
    for (const u of uploads) {
      if (!u.fileHash) continue
      const targetPo = u.poNumber ?? fallbackPo
      if (!targetPo) { skipped++; console.warn(`migrateGrnToPo: skipping upload on challan ${c._id} — no poNumber (upload and fallback both empty)`); continue }
      const r = await commitGrn(orgId, targetPo, clientGstin, {
        uploadedBy: u.uploadedBy ?? 'migration', uploadedByName: null,
        fileHash: u.fileHash, fileUrl: u.fileUrl ?? null,
        parsedPoNumber: u.poNumber ?? targetPo, parsedLines: u.parsedLines ?? [],
      })
      if (r.ok) { grnsMigrated++; posTouched.add(`${targetPo}|||${clientGstin}`) }
    }
  }
  return { challansScanned: challans.length, grnsMigrated, posTouched: posTouched.size, skipped }
}

if (require.main === module) {
  const orgId = process.argv[2]
  if (!orgId) { console.error('usage: ts-node src/migrate-grn-to-po.ts <orgId>'); process.exit(1) }
  connectDB()
    .then(() => migrateGrnToPo(orgId))
    .then(r => { console.log('GRN migration:', r); process.exit(0) })
    .catch(e => { console.error(e); process.exit(1) })
}
