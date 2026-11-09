import 'dotenv/config'
import mongoose from 'mongoose'
import Challan from './models/Challan'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoDraft from './models/PoDraft'

// One-off (2026-11-09): dispatches recorded from a GRN were saved with no product name, so screens showed the SKU
// code. services/grnDispatchRecognition now saves one; this fills the lines saved before. Name = the client's SKU
// mapping, else the PO's product line, else the PO line's description. Only blank names (or names that are just the
// SKU code) are filled; nothing else on the challan changes.
//   MONGODB_DB=mflow npx ts-node src/backfill-challan-line-names.ts            # dry run
//   MONGODB_DB=mflow npx ts-node src/backfill-challan-line-names.ts --apply
const ORG = process.env.ORG ?? 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB })
  console.log(`db "${mongoose.connection.name}" org ${ORG} ${APPLY ? 'APPLY' : 'dry run'}`)
  const challans = await Challan.find({ orgId: ORG }).select('clientGstin poNumbers lines challanNo externalInvoiceNo').lean() as any[]
  const blank = (l: any) => !l.productLabel || l.productLabel === l.clientSku
  const todo = challans.filter(c => (c.lines ?? []).some(blank))

  const maps = await ClientSkuMapping.find({ orgId: ORG }).select('clientGstin clientSku productLabel').lean() as any[]
  const mapName = new Map(maps.filter(m => m.productLabel && m.productLabel !== m.clientSku).map(m => [`${m.clientGstin}::${m.clientSku}`, m.productLabel as string]))
  const pos = [...new Set(todo.flatMap(c => c.poNumbers ?? []))]
  const drafts = await PoDraft.find({ orgId: ORG, $or: [{ poNumber: { $in: pos } }, { 'sourcePos.poNumber': { $in: pos } }] })
    .select('clientGstin lines sourcePos').lean() as any[]
  const poName = new Map<string, string>()
  const put = (k: string, v: unknown, sku: string) => { if (v && v !== sku && !poName.has(k)) poName.set(k, String(v)) }
  for (const d of drafts) for (const l of d.lines ?? []) put(`${d.clientGstin}::${l.clientSku}`, l.productLabel, l.clientSku)
  for (const d of drafts) for (const sp of d.sourcePos ?? []) for (const l of sp.lines ?? []) put(`${d.clientGstin}::${l.clientSku}`, l.productLabel || l.description, l.clientSku)

  let lines = 0, named = 0, challansChanged = 0
  const unnamed = new Set<string>()
  for (const c of todo) {
    const set: Record<string, string> = {}
    ;(c.lines ?? []).forEach((l: any, i: number) => {
      if (!blank(l)) return
      lines++
      const k = `${c.clientGstin}::${l.clientSku}`
      const name = mapName.get(k) ?? poName.get(k)
      if (!name) { unnamed.add(l.clientSku); return }
      set[`lines.${i}.productLabel`] = name
      named++
      if (!APPLY) console.log(`  ${c.externalInvoiceNo ?? c.challanNo ?? c._id}  ${l.clientSku} → ${name}`)
    })
    if (!Object.keys(set).length) continue
    challansChanged++
    if (APPLY) await Challan.updateOne({ _id: c._id, orgId: ORG }, { $set: set })
  }
  console.log(`\nchallans with an unnamed line: ${todo.length} · lines unnamed: ${lines} · ${APPLY ? 'named' : 'would name'}: ${named} on ${challansChanged} challans`)
  if (unnamed.size) console.log(`no name found anywhere for: ${[...unnamed].join(', ')}`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
