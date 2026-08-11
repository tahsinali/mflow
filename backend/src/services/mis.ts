export interface MisChannelInput {
  channel: string; clientName: string; netRevenue: number
  rawMaterialCost: number; packingCost: number; units: number; channelDirectCost: number
}
export interface MisInputs { channels: MisChannelInput[]; labourPool: number; overheadTotal: number }
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
// A challan line held OUT of the margin waterfall entirely because its product is an assembly-blend
// (ProductConfig.productType==='blend', e.g. pancake/chilla mixes) — ingredient COGS for these isn't
// costed yet (P2), so rather than silently compute ₹0 raw cost and inflate margin, the line's
// revenue+units are surfaced here instead of folded into any channel. Optional so Task 2's computeMis
// (which never sets it) is unchanged.
export interface BlendFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number }
// A non-blend challan line held OUT of the margin waterfall because it's missing master data needed
// to price or cost it correctly: 'unpriced' = no confirmed ClientSkuMapping AND no challan-line
// unitSellPrice (price would silently resolve to ₹0, understating margin while COGS still books);
// 'uncosted' = the line shipped weight (dispatchedWeightKg>0) but no RawMaterial/GrainLot cost source
// was found for its grain variety (raw cost would silently resolve to ₹0, overstating margin). Same
// "flag loudly instead of guessing" treatment as BlendFlag. Optional so Task 2's computeMis is unchanged.
// 'zero_raw_cost' = a raw cost master WAS found but resolved to ₹0 (e.g. a RawMaterial with no unitCost
// and no priced lot). A shipped physical good is never truly ₹0 raw, so a silent ₹0 is a missing-price
// gap, not a free good — excluded + flagged like 'uncosted'. (found:false stays 'uncosted'; the two are
// distinct because the fix differs: 'uncosted' = wire up the cost master, 'zero_raw_cost' = price it.)
export interface CostGapFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number; reason: 'unpriced' | 'uncosted' | 'zero_raw_cost' }
// A NON-excluding warning: the line IS counted in the waterfall, but its packing cost resolved to ₹0
// (no MaterialBom for the SKU, or the BOM's materials are unpriced). Packing is small vs raw, so dropping
// the line's real revenue over it would distort more than it fixes — surface it to be fixed, don't exclude.
export interface CostWarning { channel: string; clientName: string; sku: string; units: number; reason: 'zero_packing' }
export interface MisReport { channels: MisLine[]; company: MisLine; blendFlags?: BlendFlag[]; costGapFlags?: CostGapFlag[]; costWarnings?: CostWarning[]
  /** Whether `labour` is the actual payable from a closed payroll month, or the wage-register
   *  estimate because the month is still open. */
  labourSource?: 'actual' | 'estimate' }

const r0 = (n: number) => Math.round(n)
const pct = (v: number, rev: number) => (rev > 0 ? (v / rev) * 100 : 0)

export function computeMis(inp: MisInputs): MisReport {
  const totalUnits = inp.channels.reduce((s, c) => s + c.units, 0)
  const totalRev = inp.channels.reduce((s, c) => s + c.netRevenue, 0)

  const channels: MisLine[] = inp.channels.map(c => {
    const labour = totalUnits > 0 ? inp.labourPool * (c.units / totalUnits) : 0
    const overhead = totalRev > 0 ? inp.overheadTotal * (c.netRevenue / totalRev) : 0
    const cm1 = c.netRevenue - c.rawMaterialCost - c.packingCost - labour
    const cm2 = cm1 - c.channelDirectCost
    const ebitda = cm2 - overhead
    return {
      channel: c.channel, clientName: c.clientName,
      netRevenue: r0(c.netRevenue), rawMaterial: r0(c.rawMaterialCost), packing: r0(c.packingCost),
      labour: r0(labour), cm1: r0(cm1), channelDirect: r0(c.channelDirectCost), cm2: r0(cm2),
      overhead: r0(overhead), ebitda: r0(ebitda),
      cm1Pct: pct(cm1, c.netRevenue), cm2Pct: pct(cm2, c.netRevenue), ebitdaPct: pct(ebitda, c.netRevenue),
    }
  })

  const sum = (f: (c: MisChannelInput) => number) => inp.channels.reduce((s, c) => s + f(c), 0)
  const cRev = totalRev
  const cRaw = sum(c => c.rawMaterialCost), cPack = sum(c => c.packingCost), cDirect = sum(c => c.channelDirectCost)
  const cCm1 = cRev - cRaw - cPack - inp.labourPool
  const cCm2 = cCm1 - cDirect
  const cEbitda = cCm2 - inp.overheadTotal
  const company: MisLine = {
    channel: '__company__', clientName: 'All channels',
    netRevenue: r0(cRev), rawMaterial: r0(cRaw), packing: r0(cPack), labour: r0(inp.labourPool),
    cm1: r0(cCm1), channelDirect: r0(cDirect), cm2: r0(cCm2), overhead: r0(inp.overheadTotal), ebitda: r0(cEbitda),
    cm1Pct: pct(cCm1, cRev), cm2Pct: pct(cCm2, cRev), ebitdaPct: pct(cEbitda, cRev),
  }
  return { channels, company }
}

// ---------------------------------------------------------------------------------------------
// computeMisReport — async DB wrapper. Pulls dispatched-challan revenue/quantity, per-line COGS
// (raw material back-calculated from yield, packing from BOM), classified expenses, and the wage
// pool, then feeds the pure computeMis() waterfall above.
// ---------------------------------------------------------------------------------------------

import mongoose from 'mongoose'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'
import GrainLot from '../models/GrainLot'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import ProductionJob from '../models/ProductionJob'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Expense from '../models/Expense'
import Organization from '../models/Organization'
import { labourCostForMonth } from './payroll'
import { istMonthRange } from './misMonth'

const DISPATCHED = [...DISPATCHED_STATUSES]

// grams→raw grain gross-up factor from yield: raw = flour × (1 + (1 - yieldPct))
const grossUp = (yieldPct: number) => 1 + (1 - (yieldPct ?? 0.92))

// `found` signals whether a RawMaterial doc exists for this variety at all — the caller uses it to
// tell "legitimately ₹0-cost grain" (found:true) apart from "no cost master exists" (found:false),
// so a missing RawMaterial doesn't silently masquerade as a real ₹0 raw cost. See CostGapFlag.
// Resolve the RawMaterial a product draws from — by its explicit `rawMaterialId` FK when known (the
// authoritative link), else by a varietyKey match (legacy single-grain). A product's grainVariety is
// NOT reliably its material's varietyKey (e.g. besan→chana-dal), so resolving cost by varietyKey alone
// booked ₹0 raw cost + a spurious CostGapFlag for those products — understating COGS. `ref` carries
// whichever key the caller has; rawMaterialId wins.
export async function latestGrainCost(
  orgId: string, ref: { rawMaterialId?: string | null; varietyKey?: string | null },
  cache: Map<string, { cost: number; found: boolean }>,
): Promise<{ cost: number; found: boolean }> {
  const cacheKey = ref.rawMaterialId ? `id:${ref.rawMaterialId}` : `vk:${ref.varietyKey ?? ''}`
  if (cache.has(cacheKey)) return cache.get(cacheKey)!
  // varietyKey isn't unique (RawMaterialSchema only indexes it, no unique constraint) — tiebreak
  // deterministically so repeat calls can't pick a different doc than a prior/cached lookup.
  const rm = ref.rawMaterialId
    ? await RawMaterial.findOne({ orgId, _id: ref.rawMaterialId }).select('_id unitCost').lean() as any
    : await RawMaterial.findOne({ orgId, varietyKey: ref.varietyKey }).sort({ _id: 1 }).select('_id unitCost').lean() as any
  let cost = 0
  const found = !!rm
  if (rm) {
    const lot = await GrainLot.find({ orgId, rawMaterialId: rm._id, unitCost: { $ne: null } })
      .sort({ receivedAt: -1, createdAt: -1 }).select('unitCost').limit(1).lean() as any[]
    cost = lot[0]?.unitCost ?? rm.unitCost ?? 0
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
  finishedKg: number,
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
      const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: String(part.rawMaterialId) }, costCache)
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
  const { cost, found } = await latestGrainCost(orgId, { rawMaterialId, varietyKey: variety }, costCache)
  return { cost: finishedKg * grossUp(cfg?.yieldPct) * cost, found }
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
  finishedKg: number,
): Promise<{ cost: number; found: boolean }> {
  const rawId = cfg?.rawMaterialId ? String(cfg.rawMaterialId) : null
  if (!rawId) return { cost: 0, found: false }
  const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: rawId }, costCache)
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
  finishedKg: number, seen: Set<string> = new Set(),
): Promise<{ cost: number; found: boolean }> {
  const recipe = cfg?.blendRecipe as { kind: string; ref: string; fraction: number }[] | undefined
  if (!recipe?.length) return { cost: 0, found: false }
  let total = 0
  let allFound = true
  for (const c of recipe) {
    const frac = Number(c.fraction) || 0
    if (frac <= 0) continue
    if (c.kind === 'additive' || c.kind === 'repack') {
      const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: c.ref }, costCache)
      if (!found) allFound = false
      total += finishedKg * frac * cost   // drawn as-is — no yield gross-up
    } else if (c.kind === 'grain') {
      const partCfg = await getConfigByVariety(orgId, c.ref, cfgCache)
      const rawId = partCfg?.rawMaterialId ? String(partCfg.rawMaterialId) : null
      if (!rawId) { allFound = false; continue }
      const { cost, found } = await latestGrainCost(orgId, { rawMaterialId: rawId }, costCache)
      if (!found) allFound = false
      total += finishedKg * frac * grossUp(partCfg?.yieldPct) * cost
    } else if (c.kind === 'intermediate') {
      if (seen.has(c.ref)) { allFound = false; continue }
      const partCfg = await getConfigByVariety(orgId, c.ref, cfgCache)
      const sub = partCfg?.productType === 'blend'
        ? await blendCostForKg(orgId, partCfg, cfgCache, costCache, rmCache, 1, new Set([...seen, c.ref]))
        : await rawCostForKg(orgId, { grainVariety: c.ref }, partCfg, cfgCache, costCache, rmCache, 1)
      if (!sub.found) allFound = false
      total += finishedKg * frac * sub.cost
    }
  }
  return { cost: total, found: allFound }
}

export async function packingCostPerUnit(orgId: string, sku: string, cache: Map<string, number>): Promise<number> {
  if (cache.has(sku)) return cache.get(sku)!
  const bom = await MaterialBom.findOne({ orgId, productSku: sku }).lean() as any
  let cost = 0
  if (bom?.lines?.length) {
    const ids = bom.lines.map((l: any) => l.materialId)
    const mats = await PackingMaterial.find({ orgId, _id: { $in: ids } }).select('unitCost').lean() as any[]
    const byId = new Map(mats.map(m => [String(m._id), m.unitCost ?? 0]))
    cost = bom.lines.reduce((s: number, l: any) => s + (l.qty || 0) * (byId.get(String(l.materialId)) ?? 0), 0)
  }
  cache.set(sku, cost)
  return cost
}

export async function computeMisReport(orgId: string, month: string): Promise<MisReport> {
  const { start, end } = istMonthRange(month)

  // --- revenue + COGS per channel, from dispatched challan lines ---
  // P1 decision (Step 1): GrnReceipt aggregates accepted qty per (poNumber, clientGstin, clientSku)
  // across a WHOLE PO group — it carries no jobId/challan-line link, so a specific challan line's
  // GRN-accepted qty can't be attributed cleanly when >1 job/challan ships the same SKU under one PO.
  // TODO(P1-followup): GRN accepted-qty override once GrnReceipt reconciliation lines carry a jobId
  // or challan-line reference. For now revenue/qty is dispatch-based (Challan line dispatchedUnits).
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED }, dispatchedAt: { $gte: start, $lt: end } })
    .select('clientGstin clientName lines').lean() as any[]
  // Price master: exclude unconfirmed/`pending` (LLM-proposed) mappings — an unreviewed NLC guess
  // must never silently feed revenue. `status` enum is ['pending','confirmed'] (no 'active' value).
  const skuMaps = await ClientSkuMapping.find({ orgId, status: 'confirmed' }).select('clientGstin clientSku nlc gstRate grainVariety productionMode').lean() as any[]
  const nlcBySku = new Map(skuMaps.map(s => [`${s.clientGstin}::${s.clientSku}`, s]))
  const jobIds = new Set<string>()
  challans.forEach(c => c.lines?.forEach((l: any) => l.jobId && jobIds.add(String(l.jobId))))
  // ProductionJob carries only `grainVariety` — productType/milledRecipe/blendRecipe live on
  // ProductConfig (keyed by productKey === grainVariety), fetched below via getConfigByVariety.
  const jobs = await ProductionJob.find({ orgId, _id: { $in: [...jobIds].map(id => new mongoose.Types.ObjectId(id)) } })
    .select('grainVariety').lean() as any[]
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  const cfgCache = new Map<string, any>(), costCache = new Map<string, { cost: number; found: boolean }>()
  const bomCache = new Map<string, number>(), rmCache = new Map<string, any>()
  type Agg = { channel: string; clientName: string; netRevenue: number; rawMaterialCost: number; packingCost: number; units: number; channelDirectCost: number }
  const byChannel = new Map<string, Agg>()
  const chan = (gstin: string, name: string): Agg => {
    const key = gstin || '__untagged__'
    if (!byChannel.has(key)) byChannel.set(key, { channel: key, clientName: name || key, netRevenue: 0, rawMaterialCost: 0, packingCost: 0, units: 0, channelDirectCost: 0 })
    return byChannel.get(key)!
  }
  // Assembly-blend lines are now costed via blendCostForKg (blendRecipe roll-up) and folded into the
  // waterfall like any other line; a blend whose component cost master is missing lands in costGapByKey
  // ('uncosted') instead. blendFlagByKey is retained (always empty now) so the report's back-compat
  // `blendFlags` field still exists for any existing consumer — safe to retire once nothing reads it.
  const blendFlagByKey = new Map<string, BlendFlag>()
  // Non-blend lines missing price or cost master data — held OUT of the waterfall for the same
  // "flag loudly, don't guess ₹0" reason as blends. See CostGapFlag.
  const costGapByKey = new Map<string, CostGapFlag>()
  // Non-excluding warnings (zero packing cost) — the line still counts, this just flags the data gap.
  const costWarnByKey = new Map<string, CostWarning>()

  for (const c of challans) {
    for (const l of c.lines || []) {
      const map = nlcBySku.get(`${c.clientGstin}::${l.clientSku}`)
      // NLC is stored ex-GST (net landing cost) — see ClientSkuMapping schema comment; no GST divide needed.
      // unitSellPrice fallback: sourced from PO-line unitPrice (services/poParse.ts), which the parse
      // prompt explicitly extracts exclusive of tax — same ex-GST basis as nlc, so no divide here either.
      const price = map?.nlc ?? l.unitSellPrice ?? 0
      const units = l.dispatchedUnits || 0
      const job = jobById.get(String(l.jobId))
      // Repack/outsourced products are procured intermediate goods, not milled grain, so their job carries
      // no grainVariety (null by design) — resolve the ProductConfig via the SKU mapping's variety instead.
      // A normal milled/blend job already carries its own variety, so this is a no-op for those.
      const variety = job?.grainVariety ?? map?.grainVariety
      const cfg = await getConfigByVariety(orgId, variety, cfgCache)
      const isRepack = map?.productionMode === 'repack' || map?.productionMode === 'outsourced'
      const isAssemblyBlend = !isRepack && (cfg?.productType === 'blend' || (!!cfg?.blendRecipe?.length && !cfg?.milledRecipe?.length))
      const finishedKg = l.dispatchedWeightKg || 0
      // Repack/outsourced → cost the intermediate DIRECTLY (finishedKg × procurement cost, no yield gross-up).
      // Assembly blends cost via their blendRecipe (grain grossed-up by yield + additive/repack at material
      // cost); everything else via rawCostForKg (milled grain). A missing cost master returns found:false and
      // lands in the same 'uncosted' CostGapFlag path below — never a silent ₹0.
      const rawResult = isRepack
        ? await repackCostForKg(orgId, cfg, costCache, finishedKg)
        : isAssemblyBlend
          ? await blendCostForKg(orgId, cfg, cfgCache, costCache, rmCache, finishedKg)
          : await rawCostForKg(orgId, job, cfg, cfgCache, costCache, rmCache, finishedKg)
      const packPerUnit = await packingCostPerUnit(orgId, l.clientSku, bomCache)
      // Exclude + flag when a line's revenue or raw cost would silently distort margin:
      //  unpriced      — price resolved to ₹0 while units shipped (revenue understated).
      //  uncosted      — weight shipped but NO raw cost master found (COGS silently ₹0, margin overstated).
      //  zero_raw_cost — a cost master WAS found but priced to ₹0 (unpriced RawMaterial / no priced lot).
      //                  A shipped physical good is never truly ₹0 raw, so treat it as a gap, not free.
      const unpriced = units > 0 && price === 0
      const uncosted = finishedKg > 0 && !rawResult.found
      const zeroRaw = finishedKg > 0 && rawResult.found && rawResult.cost === 0
      if (unpriced || uncosted || zeroRaw) {
        const reason: CostGapFlag['reason'] = unpriced ? 'unpriced' : uncosted ? 'uncosted' : 'zero_raw_cost'
        const key = `${c.clientGstin || '__untagged__'}::${l.clientSku}`
        const existing = costGapByKey.get(key)
        if (existing) { existing.units += units; existing.netRevenue += units * price }
        else costGapByKey.set(key, { channel: c.clientGstin || '__untagged__', clientName: c.clientName || c.clientGstin || '__untagged__', sku: l.clientSku, units, netRevenue: units * price, reason })
        continue
      }

      const a = chan(c.clientGstin, c.clientName)
      a.netRevenue += units * price
      a.units += units
      a.packingCost += units * packPerUnit
      a.rawMaterialCost += rawResult.cost
      // Zero packing cost — line stays in the waterfall (packing is small vs raw), but flag the gap so
      // someone sets the SKU's BOM / prices its packing materials. Non-excluding, unlike the above.
      if (units > 0 && packPerUnit === 0) {
        const key = `${c.clientGstin || '__untagged__'}::${l.clientSku}`
        const existing = costWarnByKey.get(key)
        if (existing) existing.units += units
        else costWarnByKey.set(key, { channel: c.clientGstin || '__untagged__', clientName: c.clientName || c.clientGstin || '__untagged__', sku: l.clientSku, units, reason: 'zero_packing' })
      }
    }
  }

  // --- expenses: classify by costType, direct→channel, overhead→pool. No returns/credit-note model
  // exists in the codebase for P1 (grep confirmed no returns/credit-note schema), so revenue is NOT
  // netted against returns — this is a documented no-op until such a source exists.
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
  const costTypeByKey = new Map<string, string>((org?.settings?.expenseCategories || []).map((c: any) => [c.key, c.costType || 'overhead']))
  const expenses = await Expense.find({ orgId, status: { $in: ['verified', 'logged'] } }).select('clientGstin lines').lean() as any[]
  let overheadTotal = 0
  for (const e of expenses) {
    for (const l of e.lines || []) {
      if (!(l.expenseDate >= start && l.expenseDate < end)) continue
      const ct = costTypeByKey.get(l.categoryKey) || 'overhead'
      if (ct === 'excluded' || ct === 'capex') continue
      // A 'direct' line with no clientGstin can't be attributed to a channel — fall back to overhead
      // (mirroring the "unknown category → overhead" default) rather than dropping the cost entirely.
      if (ct === 'direct' && e.clientGstin) chan(e.clientGstin, e.clientGstin).channelDirectCost += l.amount || 0
      else overheadTotal += l.amount || 0
    }
  }

  // Labour is the ACTUAL payable once payroll for the month has been closed, and the wage-register
  // estimate until then (services/payroll.ts labourCostForMonth). `labourSource` is carried into the
  // report so a reader can tell a real wage bill from a projection — the difference between the two
  // is every absence and every hour of overtime in the month.
  const labour = await labourCostForMonth(orgId, month)
  const report = computeMis({ channels: [...byChannel.values()], labourPool: labour.amount, overheadTotal })
  report.labourSource = labour.source
  const blendFlags = [...blendFlagByKey.values()]
  if (blendFlags.length) report.blendFlags = blendFlags
  const costGapFlags = [...costGapByKey.values()]
  if (costGapFlags.length) report.costGapFlags = costGapFlags
  const costWarnings = [...costWarnByKey.values()]
  if (costWarnings.length) report.costWarnings = costWarnings
  return report
}
