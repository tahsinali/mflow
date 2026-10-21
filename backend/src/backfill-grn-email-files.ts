import 'dotenv/config'
import mongoose from 'mongoose'
import GrnDocument from './models/GrnDocument'
import GrnReceipt from './models/GrnReceipt'
import { pdfHash } from './services/poDedup'
import { partFileHash } from './services/grnParseXlsx'
import { fetchInboundPdfBase64, fetchInboundXlsxBase64 } from './services/resendInbound'
import { saveGrnFile, GRN_FILE_DAYS } from './services/grnFileStore'

// One-off: inbound-email GRNs filed before their attachment was archived have fileUrl null. Re-fetch each email's
// attachment from Resend (by sourceEmailId), check it hashes to the filed GRN, store it, and link it on the
// GrnDocument + GrnReceipt entries. Only the last GRN_FILE_DAYS — anything older would be deleted by the next sweep.
// Emails Resend no longer holds are listed, not guessed at.
//   npx ts-node src/backfill-grn-email-files.ts            # dry run: what would be linked
//   npx ts-node src/backfill-grn-email-files.ts --apply
const APPLY = process.argv.includes('--apply')

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!)
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) throw new Error('RESEND_API_KEY not set')
  const cutoff = new Date(Date.now() - GRN_FILE_DAYS * 86_400_000)
  const q: any = { source: 'inbound_email', fileUrl: null, sourceEmailId: { $ne: null }, uploadedAt: { $gte: cutoff } }

  const docs = await GrnDocument.find({ ...q, fileRemovedAt: null }).select('orgId fileHash sourceEmailId parsedPoNumber uploadedAt').lean() as any[]
  const receipts = await GrnReceipt.find({ grns: { $elemMatch: q } }).select('orgId grns.fileHash grns.sourceEmailId grns.parsedPoNumber grns.uploadedAt grns.fileUrl grns.source').lean() as any[]

  // One fetch per email; every GRN record it produced (a Hyperpure Excel splits into one per PO) shares the file.
  type Want = { orgId: string; fileHash: string; parsedPoNumber: string | null; uploadedAt: Date }
  const byEmail = new Map<string, Want[]>()
  const add = (id: string, w: Want) => byEmail.set(id, [...(byEmail.get(id) ?? []), w])
  for (const d of docs) add(d.sourceEmailId, d)
  for (const r of receipts) for (const g of r.grns ?? []) {
    if (g.source === 'inbound_email' && !g.fileUrl && g.sourceEmailId && new Date(g.uploadedAt) >= cutoff) add(g.sourceEmailId, { ...g, orgId: r.orgId })
  }
  console.log(`${byEmail.size} email(s) since ${cutoff.toISOString().slice(0, 10)} with GRNs lacking a file${APPLY ? '' : ' (dry run)'}`)

  let linked = 0
  const gone: string[] = [], mismatch: string[] = []
  for (const [emailId, wants] of byEmail) {
    let file: { filename: string; base64: string } | null = null, isXlsx = false
    try {
      file = await fetchInboundXlsxBase64(emailId, apiKey)
      isXlsx = !!file
      if (!file) file = await fetchInboundPdfBase64(emailId, apiKey)
    } catch (e: any) { console.log(`  ${emailId}: fetch failed — ${e?.message ?? e}`) }
    if (!file) { gone.push(emailId); continue }
    const whole = pdfHash(file.base64)
    const fits = (w: Want) => w.fileHash === whole || (isXlsx && w.fileHash === partFileHash(whole, w.parsedPoNumber))
    const hashes = [...new Set(wants.filter(fits).map(w => w.fileHash))]
    if (!hashes.length) { mismatch.push(emailId); continue }
    const orgId = wants[0].orgId
    const receivedAt = new Date(Math.min(...wants.map(w => new Date(w.uploadedAt).getTime())))
    console.log(`  ${emailId}: ${file.filename} → ${hashes.length} GRN record(s)`)
    if (!APPLY) { linked += hashes.length; continue }
    const ext = isXlsx ? '.xlsx' : '.pdf'
    const url = await saveGrnFile(orgId, { ...file, filename: /\.(pdf|xlsx?)$/i.test(file.filename) ? file.filename : `${file.filename || 'grn'}${ext}` }, receivedAt)
    if (!url) { console.log(`  ${emailId}: storage write failed`); continue }
    await GrnDocument.updateMany({ orgId, fileHash: { $in: hashes }, fileUrl: null }, { $set: { fileUrl: url } })
    await GrnReceipt.updateMany({ orgId, 'grns.fileHash': { $in: hashes } },
      { $set: { 'grns.$[g].fileUrl': url } }, { arrayFilters: [{ 'g.fileHash': { $in: hashes }, 'g.fileUrl': null }] })
    linked += hashes.length
  }
  console.log(`\n${APPLY ? 'Linked' : 'Would link'} ${linked} GRN record(s).`)
  if (gone.length) console.log(`${gone.length} email(s) no longer held by Resend (attachment gone): ${gone.join(', ')}`)
  if (mismatch.length) console.log(`${mismatch.length} email(s) whose attachment no longer matches the filed GRN (skipped): ${mismatch.join(', ')}`)
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
