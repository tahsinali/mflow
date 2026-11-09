import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan, { DISPATCHED_STATUSES } from './models/Challan'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import PackingMaterial from './models/PackingMaterial'
import RawMaterial from './models/RawMaterial'
import RawMaterialLedger from './models/RawMaterialLedger'
import { STOCK_BACKFLUSH_FROM, rawWanted, syncChallanStock } from './services/dispatchBackflush'

// One-off (2026-11-09): deduct packing and raw materials for everything dispatched since the last pack tally. Packs a job tallied before
// the cutover but that shipped after it already had their packing deducted, so each SKU's such units (FG produced minus
// everything shipped before the cutover) are forgiven, oldest shipments first, and recorded on the challan so an amend
// keeps them. Re-running posts nothing new. Dry run by default; --apply writes.
const ORG = process.argv.find(a => a.startsWith('--org='))?.slice(6) ?? 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')

;(async () => {
  await connectDB()
  const db = mongoose.connection.db!
  const cut = STOCK_BACKFLUSH_FROM
  const shipped = { orgId: ORG, status: { $in: DISPATCHED_STATUSES }, isTest: { $ne: true } }

  const produced = await db.collection('finishedgoodsledgers').aggregate([
    { $match: { orgId: ORG, reason: 'produced', createdAt: { $lt: cut } } },
    { $lookup: { from: 'finishedgoodslots', localField: 'lotId', foreignField: '_id', as: 'lot' } },
    { $unwind: '$lot' },
    { $group: { _id: '$lot.clientSku', u: { $sum: '$delta' } } },
  ]).toArray()
  const before = await Challan.aggregate([
    { $match: { ...shipped, dispatchedAt: { $lt: cut } } }, { $unwind: '$lines' },
    { $group: { _id: '$lines.clientSku', u: { $sum: '$lines.dispatchedUnits' } } },
  ])
  const sentBefore = new Map(before.map(r => [r._id as string, Number(r.u) || 0]))
  const pool = new Map<string, number>()
  for (const p of produced) {
    const left = (Number(p.u) || 0) - (sentBefore.get(p._id) ?? 0)
    if (p._id && left > 0) pool.set(p._id, left)
  }
  const poolStart = new Map(pool)

  const challans = await Challan.find({ ...shipped, dispatchedAt: { $gte: cut } }).sort({ dispatchedAt: 1, _id: 1 }).select('lines dispatchedAt packingPrepaid clientGstin status').lean() as any[]
  const unitsBySku = new Map<string, number>()
  const plan: { id: unknown; prepaid: { clientSku: string; units: number }[]; set: boolean; lines: { sku: string; units: number }[] }[] = []
  for (const c of challans) {
    const lines = new Map<string, number>()
    for (const l of c.lines ?? []) {
      if (l.jobId || !l.clientSku) continue
      lines.set(l.clientSku, (lines.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
    }
    const prepaid: { clientSku: string; units: number }[] = []
    for (const [sku, units] of lines) {
      unitsBySku.set(sku, (unitsBySku.get(sku) ?? 0) + units)
      const already = (c.packingPrepaid ?? []).find((p: any) => p.clientSku === sku)
      const take = already ? Number(already.units) : Math.min(units, pool.get(sku) ?? 0)
      if (take > 0) { pool.set(sku, (pool.get(sku) ?? 0) - take); prepaid.push({ clientSku: sku, units: take }) }
    }
    plan.push({ id: c._id, prepaid, set: !c.packingPrepaid && prepaid.length > 0, lines: [...lines].map(([sku, units]) => ({ sku, units })) })
  }

  // What it will do, per material.
  const boms = await MaterialBom.find({ orgId: ORG, productSku: { $in: [...unitsBySku.keys()] } }).lean() as any[]
  const bomBySku = new Map(boms.map(b => [b.productSku, b]))
  const deduct = new Map<string, number>()
  let forgiven = 0, deducted = 0, noBom = 0
  for (const p of plan) {
    for (const { sku, units } of p.lines) {
      const free = p.prepaid.find(x => x.clientSku === sku)?.units ?? 0
      const b = bomBySku.get(sku)
      forgiven += free
      if (!b) { noBom += units; continue }
      deducted += units - free
      for (const l of b.lines ?? []) {
        if (l.isDefault === false) continue
        deduct.set(String(l.materialId), (deduct.get(String(l.materialId)) ?? 0) + Math.round(Number(l.qty) * (units - free)))
      }
    }
  }
  const onHand = new Map((await MaterialLedger.aggregate([{ $match: { orgId: ORG } }, { $group: { _id: '$materialId', s: { $sum: '$delta' } } }])).map(r => [String(r._id), r.s as number]))
  const posted = new Map((await MaterialLedger.aggregate([{ $match: { orgId: ORG, challanId: { $ne: null } } }, { $group: { _id: '$materialId', s: { $sum: '$delta' } } }])).map(r => [String(r._id), r.s as number]))
  const mats = await PackingMaterial.find({ orgId: ORG, _id: { $in: [...deduct.keys()] } }).select('name category unitCost').lean() as any[]
  const report = mats.map(m => {
    const id = String(m._id), d = deduct.get(id) ?? 0, base = (onHand.get(id) ?? 0) - (posted.get(id) ?? 0)
    return { name: m.name, category: m.category, onHand: base, deduct: d, after: base - d, unitCost: m.unitCost ?? 0 }
  }).sort((a, b) => a.after - b.after)

  // Raw: same plan, per material.
  const rawDeduct = new Map<string, number>()
  for (const [i, p] of plan.entries()) {
    const want = await rawWanted(ORG, { ...challans[i], packingPrepaid: p.prepaid })
    for (const [id, kg] of want) rawDeduct.set(id, (rawDeduct.get(id) ?? 0) + kg)
  }
  const rawOnHand = new Map((await RawMaterialLedger.aggregate([{ $match: { orgId: ORG } }, { $group: { _id: '$rawMaterialId', s: { $sum: '$delta' } } }])).map(r => [String(r._id), r.s as number]))
  const rawPosted = new Map((await RawMaterialLedger.aggregate([{ $match: { orgId: ORG, challanId: { $ne: null } } }, { $group: { _id: '$rawMaterialId', s: { $sum: '$delta' } } }])).map(r => [String(r._id), r.s as number]))
  const rawMats = await RawMaterial.find({ orgId: ORG, _id: { $in: [...rawDeduct.keys()] } }).select('name category unitCost').lean() as any[]
  const rawReport = rawMats.map(m => {
    const id = String(m._id), d = Math.round(rawDeduct.get(id) ?? 0), base = Math.round((rawOnHand.get(id) ?? 0) - (rawPosted.get(id) ?? 0))
    return { name: m.name, category: m.category, onHand: base, deduct: d, after: base - d, unitCost: m.unitCost ?? 0 }
  }).sort((a, b) => a.after - b.after)

  console.log(JSON.stringify({ apply: APPLY, raw: rawReport, challans: plan.length, units: { forgiven, deducted, noBom }, value: Math.round(report.reduce((s, r) => s + r.deduct * r.unitCost, 0)),
    prepaidPoolBySku: [...poolStart].map(([sku, units]) => ({ sku, units, used: units - (pool.get(sku) ?? 0) })).sort((a, b) => b.units - a.units),
    materials: report }, null, 1))

  if (APPLY) {
    for (const p of plan) {
      if (p.set) await Challan.updateOne({ _id: p.id, orgId: ORG }, { $set: { packingPrepaid: p.prepaid } })
      await syncChallanStock(ORG, p.id)
    }
    console.log('applied')
  }
  await mongoose.disconnect()
})().catch(e => { console.error(e); process.exit(1) })
