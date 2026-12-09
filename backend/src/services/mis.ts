// Shared helpers + data-gap types for the detailed MIS report (services/pnl.ts): raw-material ₹
// back-calculated from milling yield (grossUp), packing ₹ from a SKU's MaterialBom, and the CostGapFlag/
// CostWarning taxonomy that pnl.ts uses to disclose excluded/incomplete lines. The former contribution-
// margin MIS engine that also lived here (computeMis / computeMisReport, and its Mis* interfaces) was
// retired when the detailed common-size report became the MIS.

import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'
import GrainLot from '../models/GrainLot'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import MaterialLedger from '../models/MaterialLedger'
import FinishedGoodsLot from '../models/FinishedGoodsLot'

// Data-gap disclosure taxonomy (consumed by services/pnl.ts). A CostGapFlag EXCLUDES a dispatch line
// from the waterfall (revenue AND cost) because price/raw-cost is missing and booking ₹0 would distort
// margin:
//   unpriced      — a TAGGED line shipped units at ₹0 price (revenue understated).
//   uncosted      — weight shipped but no raw cost master found (COGS would silently book ₹0).
//   zero_raw_cost — a cost master was found but priced ₹0 (a shipped good is never truly ₹0 raw).
//   unconfirmed_mapping — 'uncosted' only because the SKU's link to its recipe is still awaiting confirmation
//                 (Finished Goods → Config): costing trusts confirmed links only. Said separately so the
//                 page sends people to confirm the link, not to hunt for a price that is already there.
// A CostWarning keeps the line IN the waterfall but flags a zero packing cost (missing/unpriced BOM).
// productLabel/packSizeGrams are for display only (the name, not the SKU code); absent when nothing names the SKU.
export interface CostGapFlag { channel: string; clientName: string; sku: string; productLabel?: string; packSizeGrams?: number; units: number; netRevenue: number; reason: 'unpriced' | 'uncosted' | 'zero_raw_cost' | 'unconfirmed_mapping' }
export interface CostWarning { channel: string; clientName: string; sku: string; productLabel?: string; packSizeGrams?: number; units: number; reason: 'zero_packing' }
// Expense/reimbursement spend that reaches NO P&L line by accident (as opposed to a category whose
// misLine is a deliberate 'excluded', e.g. raw materials/capex costed elsewhere). Two accident modes:
//   'unknown_category'  — the line's categoryKey isn't in config at all (category renamed/deleted after
//                         logging; categoryKey is snapshotted at log time).
//   'unmapped_misline'  — the category exists but its misLine was never chosen (''), so its spend lands
//                         in no pool.
// Either way it would silently vanish from the P&L, so it's surfaced loudly instead.
export interface UnmappedExpense { categoryKey: string; categoryLabel: string; amount: number; count: number; reason: 'unknown_category' | 'unmapped_misline' }

// grams→raw grain gross-up factor from yield: raw = flour ÷ yieldPct. A 96%-yield mill needs
// 1/0.96 = 1.0417 kg of grain per kg of flour.
// This was previously `1 + (1 - yieldPct)`, the first-order expansion of 1/y. It is close at high
// yields (1.0400 vs 1.0417 at 0.96) but diverges as yield falls (1.20 vs 1.25 at 0.80) — always
// UNDERSTATING grain, i.e. understating cost exactly when there is most of it to understate.
// Guarded: a zero, negative or missing yield falls back to the default rather than returning
// Infinity and poisoning every ₹ downstream.
const DEFAULT_YIELD_PCT = 0.96
const grossUp = (yieldPct?: number | null) => {
  const y = Number(yieldPct)
  return 1 / (Number.isFinite(y) && y > 0 ? y : DEFAULT_YIELD_PCT)
}

// `found` signals whether a RawMaterial doc exists for this variety at all — the caller uses it to
// tell "legitimately ₹0-cost grain" (found:true) apart from "no cost master exists" (found:false),
// so a missing RawMaterial doesn't silently masquerade as a real ₹0 raw cost. See CostGapFlag.
// Resolve the RawMaterial a product draws from — by its explicit `rawMaterialId` FK when known (the
// authoritative link), else by a varietyKey match (legacy single-grain). A product's grainVariety is
// NOT reliably its material's varietyKey (e.g. besan→chana-dal), so resolving cost by varietyKey alone
// booked ₹0 raw cost + a spurious CostGapFlag for those products — understating COGS. `ref` carries
// whichever key the caller has; rawMaterialId wins.
// `asOf` bounds the price to what was KNOWN by then — the dispatch day (costAsOf). Without it
// the lookup took the newest priced lot as of *now*, so buying grain at a new price silently restated
// every prior month's COGS and a closed P&L never reproduced. Correcting a genuine mispricing still
// restates history (the lot's own price changed); what stops is a NEW purchase moving old months.
// The date a dispatched line is costed at (Tahsin 2026-12-09): prices apply FORWARD from the day they change, so each
// line takes the latest price on or before ITS OWN date, not the end of the period reported. The end of that IST day,
// so a lot received earlier the same day counts. A line with no date falls back to `fallback` (the period end).
const IST_MS = 5.5 * 3600 * 1000
export function costAsOf(on: Date | null | undefined, fallback: Date): Date {
  if (!on) return fallback
  const ist = new Date(new Date(on).getTime() + IST_MS)
  ist.setUTCHours(23, 59, 59, 999)
  return new Date(ist.getTime() - IST_MS)
}

// A material's RawMaterial doc + every priced lot (newest first), loaded once per caller cache. Lets a report that
// prices each line at its own date (skuProfit) pick the price for any day in memory instead of a query per day.
const grainHistory = new WeakMap<Map<string, { cost: number; found: boolean }>, Map<string, Promise<{ rm: any; lots: any[] }>>>()

export async function latestGrainCost(
  orgId: string, ref: { rawMaterialId?: string | null; varietyKey?: string | null },
  cache: Map<string, { cost: number; found: boolean }>, asOf: Date,
): Promise<{ cost: number; found: boolean }> {
  // asOf is part of the key: computePnlReport builds a compare month in the SAME request off the same
  // cache, so keying on the material alone would serve one month's price for the other's.
  const ref0 = ref.rawMaterialId ? `id:${ref.rawMaterialId}` : `vk:${ref.varietyKey ?? ''}`
  const cacheKey = `${ref0}@${asOf.getTime()}`
  if (cache.has(cacheKey)) return cache.get(cacheKey)!
  // varietyKey isn't unique (RawMaterialSchema only indexes it, no unique constraint) — tiebreak
  // deterministically so repeat calls can't pick a different doc than a prior/cached lookup.
  const hist = grainHistory.get(cache) ?? new Map<string, Promise<{ rm: any; lots: any[] }>>()
  grainHistory.set(cache, hist)
  if (!hist.has(ref0)) hist.set(ref0, (async () => {
    const rm = ref.rawMaterialId
      ? await RawMaterial.findOne({ orgId, _id: ref.rawMaterialId }).select('_id unitCost').lean() as any
      : await RawMaterial.findOne({ orgId, varietyKey: ref.varietyKey }).sort({ _id: 1 }).select('_id unitCost').lean() as any
    const lots = rm
      ? await GrainLot.find({ orgId, rawMaterialId: rm._id, unitCost: { $ne: null } })
        .sort({ receivedAt: -1, createdAt: -1 }).select('unitCost receivedAt').lean() as any[]
      : []
    return { rm, lots }
  })())
  const { rm, lots } = await hist.get(ref0)!
  let cost = 0
  const found = !!rm
  if (rm) {
    const t = asOf.getTime()
    const lot = lots.find(l => l.receivedAt && new Date(l.receivedAt).getTime() <= t)
    cost = lot?.unitCost ?? rm.unitCost ?? 0
  }
  const result = { cost, found }
  cache.set(cacheKey, result)
  return result
}

// Cached ProductConfig lookup by productKey. Uses Map.has() as the cache-hit sentinel (not `??`/
// truthiness) so a legitimately-missing config (cfg === null) is cached as a miss and never re-queried.
export async function getConfigByVariety(orgId: string, variety: string | undefined, cfgCache: Map<string, any>): Promise<any> {
  if (!variety) return undefined
  if (cfgCache.has(variety)) return cfgCache.get(variety)
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).lean()
  cfgCache.set(variety, cfg)
  return cfg
}

// Cached RawMaterial lookup by _id (used for milledRecipe parts — keyed on the id, not varietyKey).
async function getRawMaterialById(orgId: string, rawMaterialId: any, rmCache: Map<string, any>): Promise<any> {
  const key = String(rawMaterialId)
  if (rmCache.has(key)) return rmCache.get(key)
  const rm = await RawMaterial.findOne({ orgId, _id: rawMaterialId }).select('varietyKey unitCost').lean()
  rmCache.set(key, rm)
  return rm
}

// raw-material ₹ for `finishedKg` of a job's product (milled single-grain, or multi-grain milled via
// ProductConfig.milledRecipe fractions — ProductionJob itself carries no productType/milledRecipe,
// only `grainVariety`, which is the FK into ProductConfig.productKey). Assembly-blend products
// (productType:'blend') are filtered out by the caller before this is invoked — see BlendFlag.
// Returns both the ₹ cost and whether a real cost master (RawMaterial, and for milledRecipe products
// every recipe part's RawMaterial) was actually found — see CostGapFlag / latestGrainCost.
export async function rawCostForKg(
  orgId: string, job: any, cfg: any,
  cfgCache: Map<string, any>, costCache: Map<string, { cost: number; found: boolean }>, rmCache: Map<string, any>,
  finishedKg: number, asOf: Date,
): Promise<{ cost: number; found: boolean }> {
  const variety = job?.grainVariety
  const recipe = cfg?.milledRecipe as { rawMaterialId: any; fraction: number }[] | undefined
  if (recipe && recipe.length) {
    let total = 0
    let allFound = true
    for (const part of recipe) {
      const rm = await getRawMaterialById(orgId, part.rawMaterialId, rmCache)
      if (!rm) { allFound = false; continue }
      const partCfg = await getConfigByVariety(orgId, rm.varietyKey, cfgCache)
      const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: String(part.rawMaterialId) }, costCache, asOf)
      if (!found) allFound = false
      total += finishedKg * (part.fraction || 0) * grossUp(partCfg?.yieldPct) * cost
    }
    return { cost: total, found: allFound }
  }
  // Resolve the raw material via the config's explicit FK first (authoritative); varietyKey === variety
  // is only a legacy fallback and is wrong for products whose key differs from their material's.
  // NOTE: `variety` here comes from the JOB, but the caller already resolved `cfg` via the job's OR the
  // SKU mapping's variety. A job-less dispatch line (jobId:null — e.g. a GRN-reconciled or forgotten-
  // dispatch-backfilled challan) has no job.grainVariety, yet its cfg (and cfg.rawMaterialId) is still
  // resolved from the mapping. So cost off cfg.rawMaterialId when present; only bail to found:false when
  // BOTH the FK and the legacy varietyKey fallback are missing — otherwise these lines silently book ₹0.
  const rawMaterialId = cfg?.rawMaterialId ? String(cfg.rawMaterialId) : null
  if (!rawMaterialId && !variety) return { cost: 0, found: false }
  const { cost, found } = await latestGrainCost(orgId, { rawMaterialId, varietyKey: variety }, costCache, asOf)
  return { cost: finishedKg * grossUp(cfg?.yieldPct) * cost, found }
}

// Cost of `units` of a DISPATCH-ONLY (productionMode 'outsourced') SKU — bought already packed &
// labelled, so its cost is what we paid per unit, not a bulk material per kg. Source: the per-unit cost
// typed on the latest white-label receipt (FinishedGoodsLot source 'white_label') for this clientSku
// received by `asOf` (the dispatch day — a later receipt can't restate an earlier dispatch). `found:false` when no
// receipt carries a cost → caller flags 'uncosted' (never a silent ₹0). Weight plays no part.
export async function outsourcedCostForUnits(
  orgId: string, clientSku: string, units: number,
  cache: Map<string, { cost: number; found: boolean }>, asOf: Date,
): Promise<{ cost: number; found: boolean }> {
  const cacheKey = `wl:${clientSku}@${asOf.getTime()}`
  let per = cache.get(cacheKey)
  if (!per) {
    const lot = await FinishedGoodsLot.findOne({ orgId, source: 'white_label', clientSku, unitCost: { $ne: null }, receivedAt: { $lte: asOf } })
      .sort({ receivedAt: -1, createdAt: -1 }).select('unitCost').lean() as any
    per = { cost: Number(lot?.unitCost) || 0, found: !!lot }
    cache.set(cacheKey, per)
  }
  return { cost: units * per.cost, found: per.found }
}

// raw-material ₹ for `finishedKg` of a REPACK / OUTSOURCED product — a procured intermediate good
// (bought finished, e.g. a spice powder, then re-packed), NOT milled grain. Its cost is the intermediate's
// procurement cost applied DIRECTLY to the packed weight, with NO milling yield gross-up — the same 1-step
// basis as an additive/repack component inside blendCostForKg. Cost source is the same latestGrainCost
// fallback chain (latest priced lot → RawMaterial.unitCost). The repack job carries no grainVariety, so the
// caller resolves `cfg` via the SKU mapping's variety and passes it here. `found:false` when the config has
// no rawMaterialId (unmapped intermediate) or the RawMaterial is missing → caller flags the line 'uncosted'.
export async function repackCostForKg(
  orgId: string, cfg: any,
  costCache: Map<string, { cost: number; found: boolean }>,
  finishedKg: number, asOf: Date,
): Promise<{ cost: number; found: boolean }> {
  const rawId = cfg?.rawMaterialId ? String(cfg.rawMaterialId) : null
  if (!rawId) return { cost: 0, found: false }
  const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: rawId }, costCache, asOf)
  return { cost: finishedKg * cost, found }   // drawn as-is — no yield gross-up
}

// raw-material ₹ for `finishedKg` of an ASSEMBLY blend's output (productType:'blend'), rolling up its
// blendRecipe components. Cost basis matches rawCostForKg — raw ingredients only, no milling/labour
// overhead (that lives in the expense/overhead pool):
//  - grain: milled to order → resolve the component product's rawMaterialId (authoritative via its
//    ProductConfig, no varietyKey fallback) and gross up by ITS yield, exactly like a milled part.
//  - additive/repack: drawn from raw lots as-is → material cost by RawMaterial _id, no yield gross-up.
//  - intermediate (legacy): a pre-made flour → recurse into that product's cost per kg (cycle-guarded).
// `found` is false if ANY component's cost master is missing → the caller flags the line 'uncosted'
// rather than booking a silently-understated COGS. `seen` guards intermediate → intermediate cycles.
export async function blendCostForKg(
  orgId: string, cfg: any,
  cfgCache: Map<string, any>, costCache: Map<string, { cost: number; found: boolean }>, rmCache: Map<string, any>,
  finishedKg: number, asOf: Date, seen: Set<string> = new Set(),
): Promise<{ cost: number; found: boolean }> {
  const recipe = cfg?.blendRecipe as { kind: string; ref: string; fraction: number }[] | undefined
  if (!recipe?.length) return { cost: 0, found: false }
  let total = 0
  let allFound = true
  for (const c of recipe) {
    const frac = Number(c.fraction) || 0
    if (frac <= 0) continue
    if (c.kind === 'additive' || c.kind === 'repack') {
      const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: c.ref }, costCache, asOf)
      if (!found) allFound = false
      total += finishedKg * frac * cost   // drawn as-is — no yield gross-up
    } else if (c.kind === 'grain') {
      const partCfg = await getConfigByVariety(orgId, c.ref, cfgCache)
      const rawId = partCfg?.rawMaterialId ? String(partCfg.rawMaterialId) : null
      if (!rawId) { allFound = false; continue }
      const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: rawId }, costCache, asOf)
      if (!found) allFound = false
      total += finishedKg * frac * grossUp(partCfg?.yieldPct) * cost
    } else if (c.kind === 'intermediate') {
      if (seen.has(c.ref)) { allFound = false; continue }
      const partCfg = await getConfigByVariety(orgId, c.ref, cfgCache)
      const sub = partCfg?.productType === 'blend'
        ? await blendCostForKg(orgId, partCfg, cfgCache, costCache, rmCache, 1, asOf, new Set([...seen, c.ref]))
        : await rawCostForKg(orgId, { grainVariety: c.ref }, partCfg, cfgCache, costCache, rmCache, 1, asOf)
      if (!sub.found) allFound = false
      total += finishedKg * frac * sub.cost
    }
  }
  return { cost: total, found: allFound }
}

// Packing ₹ per unit of a SKU: Σ BOM qty × each material's price AS AT `asOf` (the line's own date — see costAsOf) — the
// price on its latest receipt on or before then (a packing PO receipt or a packing invoice), else the catalog price
// (Tahsin 2026-11-04). Before this it took today's catalog price, so a price change restated every past month, and a
// pouch bought through a PO at a new price never reached MIS unless someone also typed it into the catalog. A receipt
// that was later reversed (its PO's receipts for the material net to ≤ 0 by asOf) sets no price.
//
// `on` is the date of the thing being costed (a dispatch's date, an order's target date): it picks WHICH packing list
// was in force then (bomLinesOn). Prices are as at `asOf`. Omitted → the current list.
// BOM documents, loaded once per report: keyed by the caller's cost cache, so they live and die with it.
const bomDocs = new WeakMap<Map<string, number>, Map<string, any>>()
// Each material set's catalog rows + full receipt history, loaded once per report (same lifetime as bomDocs), so a
// price for any asOf is picked in memory — skuProfit prices every line at its own date.
const packHistory = new WeakMap<Map<string, number>, Map<string, Promise<{ mats: any[]; moves: any[] }>>>()

export async function packingCostPerUnit(orgId: string, sku: string, cache: Map<string, number>, asOf: Date, on?: Date | null): Promise<number> {
  const boms = bomDocs.get(cache) ?? new Map<string, any>()
  bomDocs.set(cache, boms)
  if (!boms.has(sku)) boms.set(sku, await MaterialBom.findOne({ orgId, productSku: sku }).lean() ?? null)
  const bom = boms.get(sku)
  const { lines, version } = bomLinesOn(bom, on)
  const key = `${sku}#${version}@${asOf.getTime()}`
  if (cache.has(key)) return cache.get(key)!
  let cost = 0
  if (lines.length) {
    const ids = lines.map((l: any) => l.materialId)
    const hist = packHistory.get(cache) ?? new Map<string, Promise<{ mats: any[]; moves: any[] }>>()
    packHistory.set(cache, hist)
    const hk = ids.map(String).sort().join(',')
    if (!hist.has(hk)) hist.set(hk, loadPackingHistory(orgId, ids))
    const { mats, moves } = await hist.get(hk)!
    const price = packingPricesFrom(mats, moves, asOf)
    cost = lines.reduce((s: number, l: any) => s + (l.qty || 0) * (price.get(String(l.materialId)) ?? 0), 0)
  }
  cache.set(key, cost)
  return cost
}

/** The packing list in force on `on`: the earliest superseded version still running then (until > on), else the
 *  current one. `version` names it for caching ('now' or the version's until-date). */
export function bomLinesOn(bom: any, on?: Date | null): { lines: any[]; version: string } {
  const now = { lines: bom?.lines ?? [], version: 'now' }
  if (!bom || !on || !bom.earlier?.length) return now
  const t = new Date(on).getTime()
  const hit = [...bom.earlier].filter((e: any) => new Date(e.until).getTime() > t)
    .sort((a: any, b: any) => new Date(a.until).getTime() - new Date(b.until).getTime())[0]
  return hit ? { lines: hit.lines ?? [], version: new Date(hit.until).toISOString() } : now
}

/** Each packing material's price as at `asOf`: latest priced receipt by then, else its catalog unitCost. */
export async function packingPricesAsOf(orgId: string, materialIds: any[], asOf: Date): Promise<Map<string, number>> {
  const { mats, moves } = await loadPackingHistory(orgId, materialIds, asOf)
  return packingPricesFrom(mats, moves, asOf)
}

async function loadPackingHistory(orgId: string, materialIds: any[], asOf?: Date): Promise<{ mats: any[]; moves: any[] }> {
  const [mats, moves] = await Promise.all([
    PackingMaterial.find({ orgId, _id: { $in: materialIds } }).select('unitCost').lean() as Promise<any[]>,
    MaterialLedger.find({ orgId, materialId: { $in: materialIds }, reason: { $in: ['receipt', 'receipt_reversal'] }, ...(asOf ? { createdAt: { $lte: asOf } } : {}) })
      .select('materialId reason delta unitCost poId createdAt').sort({ createdAt: -1 }).lean() as Promise<any[]>,
  ])
  return { mats, moves }
}

// Prices as at `asOf` from a loaded history (moves newest first; any after asOf are ignored).
function packingPricesFrom(mats: any[], allMoves: any[], asOf: Date): Map<string, number> {
  const t = asOf.getTime()
  const moves = allMoves.filter(m => new Date(m.createdAt).getTime() <= t)
  // Receipts a reversal undid: per (PO, material), received net of reversed ≤ 0.
  const net = new Map<string, number>()
  for (const m of moves) if (m.poId) { const k = `${m.poId}|${m.materialId}`; net.set(k, (net.get(k) ?? 0) + Number(m.delta || 0)) }
  const out = new Map<string, number>(mats.map(m => [String(m._id), Number(m.unitCost) || 0]))
  const done = new Set<string>()
  for (const m of moves) {                                  // newest first
    const id = String(m.materialId)
    if (done.has(id) || m.reason !== 'receipt' || !(Number(m.unitCost) > 0)) continue
    if (m.poId && (net.get(`${m.poId}|${m.materialId}`) ?? 0) <= 0) continue
    out.set(id, Number(m.unitCost)); done.add(id)
  }
  return out
}
