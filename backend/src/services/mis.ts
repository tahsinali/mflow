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
export interface MisReport { channels: MisLine[]; company: MisLine }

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
import { sumWagePool } from '../routes/workerWages'
import { istMonthRange } from './misMonth'

const DISPATCHED = [...DISPATCHED_STATUSES]

// grams→raw grain gross-up factor from yield: raw = flour × (1 + (1 - yieldPct))
const grossUp = (yieldPct: number) => 1 + (1 - (yieldPct ?? 0.92))

async function latestGrainCost(orgId: string, varietyKey: string, cache: Map<string, number>): Promise<number> {
  if (cache.has(varietyKey)) return cache.get(varietyKey)!
  const rm = await RawMaterial.findOne({ orgId, varietyKey }).select('_id unitCost').lean() as any
  let cost = 0
  if (rm) {
    const lot = await GrainLot.find({ orgId, rawMaterialId: rm._id, unitCost: { $ne: null } })
      .sort({ receivedAt: -1, createdAt: -1 }).select('unitCost').limit(1).lean() as any[]
    cost = lot[0]?.unitCost ?? rm.unitCost ?? 0
  }
  cache.set(varietyKey, cost)
  return cost
}

// raw-material ₹ for `finishedKg` of a job's product (milled single-grain, or in-house blend via
// ProductConfig.grainRecipe fractions — ProductionJob itself carries no productType/grainRecipe,
// only `grainVariety`, which is the FK into ProductConfig.productKey).
async function rawCostForKg(orgId: string, job: any, cfgCache: Map<string, any>, costCache: Map<string, number>, finishedKg: number): Promise<number> {
  const variety = job?.grainVariety
  let cfg = variety ? cfgCache.get(variety) : undefined
  if (variety && cfg === undefined) { cfg = await ProductConfig.findOne({ orgId, productKey: variety }).lean(); cfgCache.set(variety, cfg) }
  const recipe = cfg?.grainRecipe as { rawMaterialId: any; fraction: number }[] | undefined
  if (recipe && recipe.length) {
    let total = 0
    for (const part of recipe) {
      const rm = await RawMaterial.findOne({ orgId, _id: part.rawMaterialId }).select('varietyKey unitCost').lean() as any
      if (!rm) continue
      const partCfg = cfgCache.get(rm.varietyKey) ?? await ProductConfig.findOne({ orgId, productKey: rm.varietyKey }).lean()
      cfgCache.set(rm.varietyKey, partCfg)
      const cost = await latestGrainCost(orgId, rm.varietyKey, costCache)
      total += finishedKg * (part.fraction || 0) * grossUp(partCfg?.yieldPct) * cost
    }
    return total
  }
  if (!variety) return 0
  const cost = await latestGrainCost(orgId, variety, costCache)
  return finishedKg * grossUp(cfg?.yieldPct) * cost
}

async function packingCostPerUnit(orgId: string, sku: string, cache: Map<string, number>): Promise<number> {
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
  const skuKeys = new Set<string>()
  challans.forEach(c => c.lines?.forEach((l: any) => l.clientSku && skuKeys.add(`${c.clientGstin}::${l.clientSku}`)))
  const skuMaps = await ClientSkuMapping.find({ orgId }).select('clientGstin clientSku nlc gstRate').lean() as any[]
  const nlcBySku = new Map(skuMaps.map(s => [`${s.clientGstin}::${s.clientSku}`, s]))
  const jobIds = new Set<string>()
  challans.forEach(c => c.lines?.forEach((l: any) => l.jobId && jobIds.add(String(l.jobId))))
  // ProductionJob carries only `grainVariety` — productType/grainRecipe live on ProductConfig
  // (keyed by productKey === grainVariety), fetched below via rawCostForKg's ProductConfig lookup.
  const jobs = await ProductionJob.find({ orgId, _id: { $in: [...jobIds].map(id => new mongoose.Types.ObjectId(id)) } })
    .select('grainVariety').lean() as any[]
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  const cfgCache = new Map<string, any>(), costCache = new Map<string, number>(), bomCache = new Map<string, number>()
  type Agg = { channel: string; clientName: string; netRevenue: number; rawMaterialCost: number; packingCost: number; units: number; channelDirectCost: number }
  const byChannel = new Map<string, Agg>()
  const chan = (gstin: string, name: string): Agg => {
    const key = gstin || '__untagged__'
    if (!byChannel.has(key)) byChannel.set(key, { channel: key, clientName: name || key, netRevenue: 0, rawMaterialCost: 0, packingCost: 0, units: 0, channelDirectCost: 0 })
    return byChannel.get(key)!
  }

  for (const c of challans) {
    for (const l of c.lines || []) {
      const a = chan(c.clientGstin, c.clientName)
      const map = nlcBySku.get(`${c.clientGstin}::${l.clientSku}`)
      // NLC is stored ex-GST (net landing cost) — see ClientSkuMapping schema comment; no GST divide needed.
      const price = map?.nlc ?? l.unitSellPrice ?? 0
      const units = l.dispatchedUnits || 0
      a.netRevenue += units * price
      a.units += units
      a.packingCost += units * await packingCostPerUnit(orgId, l.clientSku, bomCache)
      const job = jobById.get(String(l.jobId))
      a.rawMaterialCost += await rawCostForKg(orgId, job, cfgCache, costCache, l.dispatchedWeightKg || 0)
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
      if (ct === 'direct') { if (e.clientGstin) chan(e.clientGstin, e.clientGstin).channelDirectCost += l.amount || 0 }
      else overheadTotal += l.amount || 0
    }
  }

  const labourPool = await sumWagePool(orgId, month)
  return computeMis({ channels: [...byChannel.values()], labourPool, overheadTotal })
}
