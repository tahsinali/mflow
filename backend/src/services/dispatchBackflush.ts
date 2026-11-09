import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientSkuMapping from '../models/ClientSkuMapping'
import GrainLot from '../models/GrainLot'
import MaterialBom from '../models/MaterialBom'
import MaterialLedger from '../models/MaterialLedger'
import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'
import RawMaterialLedger from '../models/RawMaterialLedger'
import { byFefoKey } from './fefo'
import { isExpired } from './expiry'
import { ensureSeedLot } from './reconcile/rawAdapter'
import { resolveRecipe, toRecipeConfig } from './stockoutForecast'

// Stock follows dispatches, not the floor: a shipped pack took its pouch, its labels and its grain with it (Tahsin
// 2026-11-09: dispatch is what the team records reliably, milling runs may be missed). The last
// pack tally and milling run were logged at this moment (jobs are being deprecated, Tahsin 2026-11-09); a challan
// dispatched before it had its inputs deducted by the job, so it is never touched here.
export const STOCK_BACKFLUSH_FROM = new Date('2026-09-26T13:35:37Z')

const CHALLAN_FIELDS = 'status isTest dispatchedAt clientGstin lines packingPrepaid'
const round3 = (n: number) => Math.round(n * 1000) / 1000

interface ChallanDoc { _id: any; status: string; isTest?: boolean; dispatchedAt?: Date; clientGstin?: string; lines?: any[]; packingPrepaid?: { clientSku: string; units: number }[] }

// Units on this challan that still need their inputs deducted, per SKU. A line naming a job is skipped (the job already
// deducted), and so are units packed before the cutover (see packingPrepaid).
function unitsToDeduct(c: ChallanDoc): Map<string, number> {
  const out = new Map<string, number>()
  for (const l of c.lines ?? []) {
    if (l.jobId || !l.clientSku) continue
    out.set(l.clientSku, (out.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
  }
  for (const p of c.packingPrepaid ?? []) {
    if (out.has(p.clientSku)) out.set(p.clientSku, Math.max(0, out.get(p.clientSku)! - (Number(p.units) || 0)))
  }
  return out
}

export async function packingWanted(orgId: string, c: ChallanDoc): Promise<Map<string, number>> {
  const units = unitsToDeduct(c)
  const boms = await MaterialBom.find({ orgId, productSku: { $in: [...units.keys()] } }).select('productSku lines').lean() as any[]
  const want = new Map<string, number>()
  for (const b of boms) {
    for (const l of b.lines ?? []) {
      if (l.isDefault === false) continue
      const id = String(l.materialId)
      want.set(id, (want.get(id) ?? 0) + Math.round(Number(l.qty) * (units.get(b.productSku) ?? 0)))
    }
  }
  return want
}

// Raw material kg this challan drew: units x pack kg x recipe share / yield. SKUs with no recipe (outsourced goods
// bought finished) draw nothing.
export async function rawWanted(orgId: string, c: ChallanDoc): Promise<Map<string, number>> {
  const units = unitsToDeduct(c)
  const mappings = await ClientSkuMapping.find({ orgId, clientSku: { $in: [...units.keys()] } }).select('clientSku clientGstin grainVariety packSizeGrams productionMode').lean() as any[]
  const [configs, raws] = await Promise.all([
    ProductConfig.find({ orgId }).select('productKey productType yieldPct rawMaterialId milledRecipe blendRecipe').lean(),
    RawMaterial.find({ orgId }).select('varietyKey').lean(),
  ])
  const recipes = new Map(configs.map(p => [p.productKey as string, toRecipeConfig(p)]))
  const rawIdByVariety: Record<string, string> = {}
  for (const r of raws as any[]) if (r.varietyKey) rawIdByVariety[r.varietyKey] = String(r._id)

  const want = new Map<string, number>()
  for (const [sku, n] of units) {
    const m = mappings.find(x => x.clientSku === sku && x.clientGstin === c.clientGstin) ?? mappings.find(x => x.clientSku === sku)
    if (!m || m.productionMode === 'outsourced' || !m.grainVariety) continue
    const line = (c.lines ?? []).find(l => l.clientSku === sku)
    const kg = (n * (Number(line?.packSizeGrams) || Number(m.packSizeGrams) || 0)) / 1000
    const recipe = recipes.get(m.grainVariety)
    if (!recipe || !(kg > 0)) continue
    for (const part of resolveRecipe(recipe, rawIdByVariety, recipes)) {
      const y = part.appliesYield && part.yieldPct > 0 ? part.yieldPct : 1
      want.set(part.inputId, (want.get(part.inputId) ?? 0) + (kg * part.fraction) / y)
    }
  }
  return want
}

async function syncPacking(orgId: string, c: ChallanDoc, at: Date): Promise<void> {
  const want = await packingWanted(orgId, c)
  const posted = await MaterialLedger.find({ orgId, challanId: c._id }).select('materialId delta').lean() as any[]
  const have = new Map<string, number>()
  for (const r of posted) have.set(String(r.materialId), (have.get(String(r.materialId)) ?? 0) + Number(r.delta))
  const rows = [...new Set([...want.keys(), ...have.keys()])]
    .map(materialId => ({ materialId, delta: -(want.get(materialId) ?? 0) - (have.get(materialId) ?? 0) }))
    .filter(r => r.delta !== 0)
    .map(r => ({
      orgId, materialId: r.materialId, delta: r.delta, challanId: c._id,
      // Dated when the goods left, so as-of valuation and monthly usage land in the right period.
      reason: r.delta < 0 ? 'consumption' : 'adjustment', createdBy: 'dispatch-backflush', createdAt: at,
    }))
  if (rows.length) await MaterialLedger.insertMany(rows)
}

// Draw `kg` FEFO from the material's in-date open lots. What they can't cover goes on its seed lot (the one a physical
// count corrects), so a real lot's remaining never goes negative for goods already shipped.
async function drawFefo(orgId: string, rawMaterialId: string, kg: number, now: Date): Promise<{ lotId: string; kg: number }[]> {
  // Grain never draws on a real lot: which lot was milled is for the miller to say, so a lot stays pickable until milling
  // runs have used it, whatever has shipped. The seed lot alone carries the dispatch side.
  const raw = await RawMaterial.findOne({ _id: rawMaterialId, orgId }).select('category').lean() as any
  if (raw?.category === 'grain') return [{ lotId: await ensureSeedLot(orgId, rawMaterialId, 'dispatch-backflush'), kg }]
  const lots = await GrainLot.find({ orgId, rawMaterialId, status: 'open' }).select('lotId expiresAt createdAt').lean() as any[]
  const ledger = await RawMaterialLedger.aggregate([{ $match: { orgId, lotId: { $in: lots.map(l => l.lotId) } } }, { $group: { _id: '$lotId', s: { $sum: '$delta' } } }])
  const remaining = new Map(ledger.map(r => [r._id as string, Number(r.s)]))
  const out: { lotId: string; kg: number }[] = []
  let left = kg
  const fefo = lots.map(l => ({ ...l, _id: l.lotId, remaining: remaining.get(l.lotId) ?? 0 })).filter(l => l.remaining > 1e-6 && !isExpired(l.expiresAt, now)).sort(byFefoKey as any)
  for (const l of fefo) {
    if (left <= 1e-6) break
    const take = Math.min(left, l.remaining)
    out.push({ lotId: l.lotId, kg: take })
    left -= take
  }
  if (left > 1e-6) out.push({ lotId: await ensureSeedLot(orgId, rawMaterialId, 'dispatch-backflush'), kg: left })
  return out
}

async function syncRaw(orgId: string, c: ChallanDoc, at: Date): Promise<void> {
  const want = await rawWanted(orgId, c)
  const posted = await RawMaterialLedger.find({ orgId, challanId: c._id }).select('rawMaterialId lotId delta').lean() as any[]
  const netByMat = new Map<string, Map<string, number>>()
  for (const r of posted) {
    const id = String(r.rawMaterialId)
    const lots = netByMat.get(id) ?? new Map<string, number>()
    netByMat.set(id, lots)
    lots.set(r.lotId, (lots.get(r.lotId) ?? 0) + Number(r.delta))
  }
  const rows: any[] = []
  const touched = new Set<string>()
  for (const id of new Set([...want.keys(), ...netByMat.keys()])) {
    const lots = netByMat.get(id) ?? new Map<string, number>()
    const net = [...lots.values()].reduce((s, v) => s + v, 0)
    const diff = round3(-(want.get(id) ?? 0) - net)
    if (diff === 0) continue
    const base = { orgId, rawMaterialId: id, challanId: c._id, createdBy: 'dispatch-backflush', createdAt: at }
    if (diff < 0) {
      for (const d of await drawFefo(orgId, id, -diff, at)) {
        rows.push({ ...base, lotId: d.lotId, delta: -round3(d.kg), reason: 'consumption' })
        touched.add(d.lotId)
      }
    } else {
      // An amend gave some back: return it to the lots this challan drew from.
      let left = diff
      for (const [lotId, v] of lots) {
        if (left <= 1e-6 || v >= 0) continue
        const give = Math.min(left, -v)
        rows.push({ ...base, lotId, delta: round3(give), reason: 'adjustment' })
        touched.add(lotId)
        left -= give
      }
    }
  }
  if (rows.length) await RawMaterialLedger.insertMany(rows)
  for (const lotId of touched) {
    const s = await RawMaterialLedger.aggregate([{ $match: { orgId, lotId } }, { $group: { _id: null, s: { $sum: '$delta' } } }])
    const left = Number(s[0]?.s ?? 0)
    if (left <= 1e-6) await GrainLot.updateOne({ orgId, lotId, status: 'open', qtyReceived: { $gt: 0 } }, { $set: { status: 'exhausted' } })
    else await GrainLot.updateOne({ orgId, lotId, status: 'exhausted' }, { $set: { status: 'open' } })
  }
}

// Bring one challan's deductions in line with what it says shipped. Safe to run any number of times: it posts only the
// difference from the rows already on the ledgers for this challan, so an amend corrects itself and a retry adds
// nothing. Never blocks, and stock may go negative: the goods already left, and a negative on-hand means a count is due.
export async function syncChallanStock(orgId: string, challanId: unknown): Promise<void> {
  const c = await Challan.findOne({ _id: challanId, orgId }).select(CHALLAN_FIELDS).lean() as unknown as ChallanDoc | null
  if (!c || c.isTest || !(DISPATCHED_STATUSES as readonly string[]).includes(c.status)) return
  const at = c.dispatchedAt ? new Date(c.dispatchedAt) : new Date()
  if (at < STOCK_BACKFLUSH_FROM) return
  await withChallanLock(orgId, c._id, async () => {
    // Re-read inside the lock: a sync we waited on may have followed an amend this copy predates.
    const fresh = await Challan.findOne({ _id: c._id, orgId }).select(CHALLAN_FIELDS).lean() as unknown as ChallanDoc
    await syncPacking(orgId, fresh, at)
    await syncRaw(orgId, fresh, at)
  })
}

// Two syncs of one challan at once (a double-submitted amend) would both read the same posted rows and both post the
// difference. One at a time per challan; a lock left by a crashed sync lapses. Giving up throws, and the callers log it:
// the next sync of this challan, or a re-run of the catch-up, posts whatever was missed.
const LOCK_LAPSE_MS = 60_000
async function withChallanLock(orgId: string, challanId: any, fn: () => Promise<void>): Promise<void> {
  for (let tries = 0; ; tries++) {
    const now = new Date()
    const got = await Challan.updateOne(
      { _id: challanId, orgId, $or: [{ stockSyncLockAt: null }, { stockSyncLockAt: { $lt: new Date(now.getTime() - LOCK_LAPSE_MS) } }] },
      { $set: { stockSyncLockAt: now } }, { timestamps: false },
    )
    if (got.modifiedCount === 1) break
    if (tries >= 50) throw new Error(`challan ${String(challanId)} stock sync is busy`)
    await new Promise(r => setTimeout(r, 200))
  }
  try { await fn() } finally {
    await Challan.updateOne({ _id: challanId, orgId }, { $unset: { stockSyncLockAt: 1 } }, { timestamps: false })
  }
}
