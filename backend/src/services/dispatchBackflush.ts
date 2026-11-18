import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientSkuMapping from '../models/ClientSkuMapping'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'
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

// Bought-in finished goods (outsourced SKUs) this challan shipped, per SKU. Their stock is the white-label lots minted
// when a white-label PO is received, so a shipped unit leaves one of those lots.
export async function fgWanted(orgId: string, c: ChallanDoc): Promise<Map<string, number>> {
  const units = unitsToDeduct(c)
  const mappings = await ClientSkuMapping.find({ orgId, clientSku: { $in: [...units.keys()] } }).select('clientSku clientGstin productionMode').lean() as any[]
  const want = new Map<string, number>()
  for (const [sku, n] of units) {
    const m = mappings.find(x => x.clientSku === sku && x.clientGstin === c.clientGstin) ?? mappings.find(x => x.clientSku === sku)
    if (m?.productionMode === 'outsourced' && n > 0) want.set(sku, n)
  }
  return want
}

// Only rows this sync wrote count as "already posted": the job-based finalize writes its own challan-tagged rows for
// job lines, which this sync never touches.
const FG_BY = 'dispatch-backflush'

async function syncFg(orgId: string, c: ChallanDoc, at: Date): Promise<void> {
  const want = await fgWanted(orgId, c)
  const posted = await FinishedGoodsLedger.find({ orgId, challanId: c._id, createdBy: FG_BY }).select('lotId delta').lean() as any[]
  const postedLots = posted.length ? await FinishedGoodsLot.find({ orgId, _id: { $in: posted.map(r => r.lotId) } }).select('clientSku').lean() as any[] : []
  const skuByLot = new Map(postedLots.map(l => [String(l._id), l.clientSku as string]))
  // Net units already taken, per SKU and per lot (negative = taken).
  const netBySku = new Map<string, Map<string, number>>()
  for (const r of posted) {
    const sku = skuByLot.get(String(r.lotId))
    if (!sku) continue
    const lots = netBySku.get(sku) ?? new Map<string, number>()
    netBySku.set(sku, lots)
    lots.set(String(r.lotId), (lots.get(String(r.lotId)) ?? 0) + Number(r.delta))
  }

  const rows: any[] = []
  // Stamped with the ship date, so the FG value report puts the dispatch in the right period.
  const base = { orgId, challanId: c._id, createdBy: FG_BY, createdAt: at, updatedAt: at }
  for (const sku of new Set([...want.keys(), ...netBySku.keys()])) {
    const lots = netBySku.get(sku) ?? new Map<string, number>()
    const taken = -[...lots.values()].reduce((s, v) => s + v, 0)
    const diff = (want.get(sku) ?? 0) - taken
    if (diff > 0) {
      // Oldest receipt first. A lot gives up only what it holds, so FG on-hand never goes negative (the existing FG
      // rule); what no lot covers is flagged, and the next sync of this challan takes it once the receipt is entered.
      const wl = await FinishedGoodsLot.find({ orgId, source: 'white_label', clientSku: sku }).sort({ receivedAt: 1, _id: 1 }).select('_id').lean() as any[]
      const sums = wl.length ? await FinishedGoodsLedger.aggregate([{ $match: { orgId, lotId: { $in: wl.map(l => l._id) } } }, { $group: { _id: '$lotId', s: { $sum: '$delta' } } }]) : []
      const onHand = new Map(sums.map(s => [String(s._id), Number(s.s)]))
      let left = diff
      for (const l of wl) {
        if (left <= 0) break
        const take = Math.min(left, Math.max(0, onHand.get(String(l._id)) ?? 0))
        if (take <= 0) continue
        rows.push({ ...base, lotId: l._id, delta: -take, reason: 'dispatched' })
        left -= take
      }
      if (left > 0) await flagUncovered(orgId, c, sku, want.get(sku) ?? 0, left)
    } else if (diff < 0) {
      // An amend shipped fewer: return them to the lots this challan took from.
      let give = -diff
      for (const [lotId, v] of lots) {
        if (give <= 0 || v >= 0) continue
        const back = Math.min(give, -v)
        rows.push({ ...base, lotId, delta: back, reason: 'adjustment', note: 'dispatch amended' })
        give -= back
      }
    }
  }
  if (rows.length) await FinishedGoodsLedger.insertMany(rows, { timestamps: false } as any)
}

async function flagUncovered(orgId: string, c: ChallanDoc, sku: string, units: number, uncovered: number): Promise<void> {
  // One open flag per challan + SKU: a re-sync (amend, catch-up rerun) must not pile up duplicates.
  const open = await SystemFlag.findOne({ orgId, type: 'fg_dispatch_no_stock', status: { $ne: 'resolved' }, 'payload.challanId': String(c._id), 'payload.clientSku': sku }).select('_id').lean()
  if (open) return
  await emitFlag({
    orgId, type: 'fg_dispatch_no_stock', source: 'finished_goods', severity: 'critical', audience: ['common'],
    message: `Dispatched ${units} unit(s) of bought-in SKU ${sku} but only ${units - uncovered} were covered by received stock (${uncovered} uncovered). Receive the white-label PO for it.`,
    payload: { challanId: String(c._id), clientSku: sku, units, uncovered },
    createdBy: FG_BY,
  })
}

// Bring one challan's deductions in line with what it says shipped. Safe to run any number of times: it posts only the
// difference from the rows already on the ledgers for this challan, so an amend corrects itself and a retry adds
// nothing. Never blocks, and packing/raw stock may go negative: the goods already left, and a negative on-hand means a
// count is due. (Bought-in FG instead never goes negative and flags what it can't cover; see syncFg.)
export async function syncChallanStock(orgId: string, challanId: unknown): Promise<void> {
  await syncChallan(orgId, challanId, { packing: true, raw: true, fg: true })
}

// Finished goods only: the one-off catch-up for bought-in goods, which must not re-post packing or raw.
export async function syncChallanFg(orgId: string, challanId: unknown): Promise<void> {
  await syncChallan(orgId, challanId, { packing: false, raw: false, fg: true })
}

async function syncChallan(orgId: string, challanId: unknown, what: { packing: boolean; raw: boolean; fg: boolean }): Promise<void> {
  const c = await Challan.findOne({ _id: challanId, orgId }).select(CHALLAN_FIELDS).lean() as unknown as ChallanDoc | null
  if (!c || c.isTest || !(c.status === 'void' || (DISPATCHED_STATUSES as readonly string[]).includes(c.status))) return
  const at = c.dispatchedAt ? new Date(c.dispatchedAt) : new Date()
  if (at < STOCK_BACKFLUSH_FROM) return
  await withChallanLock(orgId, c._id, async () => {
    // Re-read inside the lock: a sync we waited on may have followed an amend this copy predates.
    const read = await Challan.findOne({ _id: c._id, orgId }).select(CHALLAN_FIELDS).lean() as unknown as ChallanDoc
    // A voided dispatch shipped nothing: syncing it to no lines gives back everything it took.
    const fresh: ChallanDoc = read.status === 'void' ? { ...read, lines: [], packingPrepaid: [] } : read
    if (what.packing) await syncPacking(orgId, fresh, at)
    if (what.raw) await syncRaw(orgId, fresh, at)
    if (what.fg) await syncFg(orgId, fresh, at)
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
