import PackingMaterial from '../models/PackingMaterial'
import RawMaterial from '../models/RawMaterial'
import Consumable from '../models/Consumable'
import MaterialLedger from '../models/MaterialLedger'
import RawMaterialLedger from '../models/RawMaterialLedger'
import ConsumableLedger from '../models/ConsumableLedger'
import MaterialPO from '../models/MaterialPO'
import GrainLot from '../models/GrainLot'
import ProductionJob from '../models/ProductionJob'
import SystemFlag from '../models/SystemFlag'
import { rawMaterialIdByVariety } from './rawIdentity'
import { onHandByMaterial, onHandByRawMaterial } from './ledgerOnHand'

// Materials Waste analytics: purchase-vs-consumption over a window, flagging three kinds of waste —
// OVERBUY (bought far past the run-rate), OVER-CONSUME (used more than output implies), and STALE
// (on-hand with zero use). Read-only over the existing ledgers; no new writes, no new schema.
//
// Purchase and consumption both live as signed deltas in the per-category ledgers (MaterialLedger for
// packing, RawMaterialLedger for grain/additives, ConsumableLedger for consumables). On-hand = Σ all
// deltas; window sums filter by createdAt. MaterialPO gives the on-order pipeline. Grain over-consumption
// is NOT recomputed from a yield standard — it surfaces the stock_discrepancy flags rawConsumption
// already emits when a milling run over-draws its declared lots.
//
// Test data: the ledger fact tables carry no isTest flag, so — like purchasingReport and the coverage
// engine — this scopes by orgId alone. A live org has no test rows mixed into these ledgers.

const DAY = 24 * 60 * 60 * 1000
// Days-of-cover past which a still-growing stock reads as overbought. One knob; promote to org config
// only if the mill wants to tune it (YAGNI until then).
export const OVERBUY_COVER_DAYS = 60
// PO statuses that still count as "in flight" — their unreceived remainder is incoming stock.
const OPEN_PO_STATUSES = new Set(['draft', 'pending_approval', 'approved', 'sent', 'partially_received'])

export type WasteCategory = 'grain' | 'additive' | 'packing' | 'consumable'
export type WasteFlagType = 'overbuy' | 'overconsume' | 'stale'

// One material's raw aggregates over the window — the input to the pure classifier below. Kept separate
// from the DB layer so the flag logic is unit-testable without a database.
export interface MaterialAgg {
  materialId: string
  name: string
  category: WasteCategory
  unit: string
  unitCost: number | null
  onHand: number       // Σ all-time deltas
  purchasedW: number   // Σ +deltas (receipt/stock_in) in window
  consumedW: number    // Σ |−deltas| that represent use (consumption) in window
  scrapW: number       // Σ |−deltas| that represent waste (misprint/write_off) in window
  onOrder: number      // Σ (qtyOrdered − qtyReceived) across open POs
  usageTracked: boolean          // consumables have no job-consumption → no run-rate
  grainDiscrepancies: number     // count of stock_discrepancy consumption flags in window (grain only)
  oldestLotAgeDays: number | null // grain: age of the oldest still-open lot
}

export interface WasteFlag {
  type: WasteFlagType
  qty: number              // the offending quantity (excess bought / scrap / idle on-hand), in `unit`
  value: number | null     // ₹ impact (null when money-blind, or when a grain flag carries no qty)
  detail?: string          // short human note (e.g. "3 discrepancy flags", "oldest lot 74d")
}

export interface MaterialWasteRow {
  materialId: string
  name: string
  category: WasteCategory
  unit: string
  purchased: number
  consumed: number
  onHand: number
  onOrder: number
  daysOfCover: number | null   // null = infinite (no consumption in window)
  flags: WasteFlag[]
  wasteValue: number | null    // Σ of flag values, for ranking; null when money-blind
  rankQty: number              // quantity proxy for ranking when money-blind
  purchaseValue?: number | null // consumables only: ₹ purchased in window (their sole "impact")
}

// Round to whole units for display; keep a little precision for kg.
const r0 = (n: number) => Math.round(n)
const r1 = (n: number) => Math.round(n * 10) / 10

// PURE: turn one material's aggregates into its flagged row (or null if nothing is wrong). `moneyVisible`
// decides whether ₹ impacts are attached. This is the whole waste-detection policy in one testable place.
export function evaluateWaste(agg: MaterialAgg, windowDays: number, moneyVisible: boolean): MaterialWasteRow | null {
  const cost = agg.unitCost != null && agg.unitCost > 0 ? agg.unitCost : null
  const val = (qty: number): number | null => (moneyVisible && cost != null ? r0(qty * cost) : null)

  const dailyRate = agg.consumedW > 0 ? agg.consumedW / windowDays : 0
  const daysOfCover = dailyRate > 0 ? agg.onHand / dailyRate : null

  const flags: WasteFlag[] = []

  // OVERBUY — bought more than used AND the resulting cover runs past the threshold. Requires a real
  // run-rate (consumedW > 0); a material with zero use is caught by STALE instead, not double-flagged.
  if (agg.usageTracked && agg.consumedW > 0 && agg.onHand > 0 &&
      agg.purchasedW > agg.consumedW && daysOfCover != null && daysOfCover > OVERBUY_COVER_DAYS) {
    const excess = agg.purchasedW - agg.consumedW
    flags.push({ type: 'overbuy', qty: r1(excess), value: val(excess),
      detail: `${Math.round(daysOfCover)}d cover` })
  }

  // OVER-CONSUME — packing/consumables: physical scrap (misprint + write-off) above what went into
  // product; this IS the over-BOM overage in the ledger. Grain: surface the discrepancy flags the
  // milling consumption hook already raises (no yield standard invented), which carry no clean kg.
  if (agg.category === 'grain' || agg.category === 'additive') {
    if (agg.grainDiscrepancies > 0) {
      flags.push({ type: 'overconsume', qty: 0, value: null,
        detail: `${agg.grainDiscrepancies} discrepancy flag${agg.grainDiscrepancies > 1 ? 's' : ''}` })
    }
  } else if (agg.scrapW > 0) {
    flags.push({ type: 'overconsume', qty: r1(agg.scrapW), value: val(agg.scrapW), detail: 'scrap / misprint' })
  }

  // STALE — on-hand sitting with zero consumption in the window. Grain shows the oldest open lot's age.
  if (agg.onHand > 0 && agg.consumedW === 0) {
    const detail = agg.oldestLotAgeDays != null ? `oldest lot ${agg.oldestLotAgeDays}d` : 'no movement in window'
    flags.push({ type: 'stale', qty: r1(agg.onHand), value: val(agg.onHand), detail })
  }

  if (flags.length === 0) return null

  const wasteValue = moneyVisible
    ? flags.reduce((s, f) => s + (f.value ?? 0), 0)
    : null
  // Money-blind ranking: the largest offending quantity across this row's flags.
  const rankQty = flags.reduce((m, f) => Math.max(m, f.qty), 0)

  return {
    materialId: agg.materialId,
    name: agg.name,
    category: agg.category,
    unit: agg.unit,
    purchased: r1(agg.purchasedW),
    consumed: r1(agg.consumedW),
    onHand: r1(agg.onHand),
    onOrder: r1(agg.onOrder),
    daysOfCover: daysOfCover != null ? Math.round(daysOfCover) : null,
    flags,
    wasteValue,
    rankQty,
  }
}

export interface WasteKpis {
  excessPurchasingValue: number | null
  excessPurchasingCount: number
  deadStockValue: number | null
  staleCount: number
  overConsumeValue: number | null
  overConsumeCount: number
  onOrderValue: number | null
  onOrderQty: number
  // Purchases view (consumables) only — total spend + item count in the window; null/0 in waste view.
  totalPurchasedValue: number | null
  purchasedCount: number
}

// PURE: roll the flagged rows (+ the full on-order figure) into the four headline tiles.
export function summarizeKpis(rows: MaterialWasteRow[], onOrderValueAll: number | null, onOrderQtyAll: number, moneyVisible: boolean): WasteKpis {
  let excessV = 0, deadV = 0, ocV = 0
  let excessC = 0, staleC = 0, ocC = 0
  for (const row of rows) {
    for (const f of row.flags) {
      if (f.type === 'overbuy') { excessC++; excessV += f.value ?? 0 }
      if (f.type === 'stale') { staleC++; deadV += f.value ?? 0 }
      if (f.type === 'overconsume') { ocC++; ocV += f.value ?? 0 }
    }
  }
  return {
    excessPurchasingValue: moneyVisible ? excessV : null,
    excessPurchasingCount: excessC,
    deadStockValue: moneyVisible ? deadV : null,
    staleCount: staleC,
    overConsumeValue: moneyVisible ? ocV : null,
    overConsumeCount: ocC,
    onOrderValue: moneyVisible ? onOrderValueAll : null,
    onOrderQty: onOrderQtyAll,
    totalPurchasedValue: null,
    purchasedCount: 0,
  }
}

// 'waste' = grain/additive/packing/all (flag overbuy/over-consume/stale). 'purchases' = consumables,
// which have no auto-deduction, so there's nothing to flag — just a purchase/spend summary.
export type ReportView = 'waste' | 'purchases'

export interface MaterialsWasteReport {
  windowDays: number
  category: WasteCategory | 'all'
  view: ReportView
  moneyVisible: boolean
  generatedAt: string
  rows: MaterialWasteRow[]
  kpis: WasteKpis
  scanned: number    // total materials examined (flagged or not)
}

// Split window +in / −use / −scrap for already window-bounded rows (the caller queries
// `createdAt >= fromT` at the DB level — on-hand, being lifetime, is a separate aggregation via
// services/ledgerOnHand.ts, not folded in here).
interface LedgerRowLite { key: string; delta: number; reason: string }
const RECEIPT_REASONS = new Set(['receipt', 'stock_in'])
const SCRAP_REASONS = new Set(['misprint', 'write_off'])

function foldWindowed(rows: LedgerRowLite[]) {
  const purchasedW = new Map<string, number>()
  const consumedW = new Map<string, number>()
  const scrapW = new Map<string, number>()
  const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v)
  for (const r of rows) {
    if (r.delta > 0 && RECEIPT_REASONS.has(r.reason)) add(purchasedW, r.key, r.delta)
    else if (r.delta < 0 && SCRAP_REASONS.has(r.reason)) add(scrapW, r.key, -r.delta)
    else if (r.delta < 0) add(consumedW, r.key, -r.delta)   // consumption (and, for consumables, adjustment-out)
  }
  return { purchasedW, consumedW, scrapW }
}

// DB: assemble the full report for one org. `moneyVisible` comes from the route (hasMoneyAccess).
export async function computeMaterialsWaste(
  orgId: string,
  opts: { windowDays?: number; category?: string; moneyVisible: boolean },
): Promise<MaterialsWasteReport> {
  const windowDays = Number.isFinite(opts.windowDays) && (opts.windowDays as number) > 0
    ? Math.min(365, Math.floor(opts.windowDays as number)) : 30
  const category: WasteCategory | 'all' =
    (['grain', 'additive', 'packing', 'consumable'] as const).includes(opts.category as WasteCategory)
      ? (opts.category as WasteCategory) : 'all'
  const now = new Date()
  const fromT = now.getTime() - windowDays * DAY
  const moneyVisible = opts.moneyVisible

  // Consumables have no auto-deduction, so they carry no waste to flag — they only appear in their own
  // purchases view, never in 'all'. Everything else is a waste view.
  const view: ReportView = category === 'consumable' ? 'purchases' : 'waste'
  const wantPacking = category === 'all' || category === 'packing'
  const wantGrain = category === 'all' || category === 'grain' || category === 'additive'
  const wantConsumable = category === 'consumable'

  // On-order across every open PO, grouped by material id (line.materialId matches our _id strings).
  // Untyped filter (like purchasingReport) so the enum `$in` isn't rejected by Mongoose strict typing.
  const openPoFilter: Record<string, unknown> = { orgId, status: { $in: [...OPEN_PO_STATUSES] } }
  const openPos = await MaterialPO.find(openPoFilter).select('lines').lean()
  const onOrderByMat = new Map<string, number>()
  for (const po of openPos as any[]) {
    for (const l of (Array.isArray(po.lines) ? po.lines : [])) {
      const remaining = (Number(l.qtyOrdered) || 0) - (Number(l.qtyReceived) || 0)
      if (remaining > 0 && l.materialId) {
        const k = String(l.materialId)
        onOrderByMat.set(k, (onOrderByMat.get(k) ?? 0) + remaining)
      }
    }
  }

  const aggs: MaterialAgg[] = []

  if (wantPacking) {
    const [mats, onHand, windowedLedger] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).select('name unit unitCost category').lean(),
      onHandByMaterial(orgId),
      MaterialLedger.find({ orgId, createdAt: { $gte: new Date(fromT) } }).select('materialId delta reason').lean(),
    ])
    const folded = foldWindowed(
      (windowedLedger as any[]).map(r => ({ key: String(r.materialId), delta: Number(r.delta) || 0, reason: String(r.reason) })),
    )
    for (const m of mats as any[]) {
      const id = String(m._id)
      aggs.push({
        materialId: id, name: String(m.name), category: 'packing', unit: String(m.unit || 'pieces'),
        unitCost: m.unitCost != null ? Number(m.unitCost) : null,
        onHand: onHand[id] ?? 0, purchasedW: folded.purchasedW.get(id) ?? 0,
        consumedW: folded.consumedW.get(id) ?? 0, scrapW: folded.scrapW.get(id) ?? 0,
        onOrder: onOrderByMat.get(id) ?? 0, usageTracked: true,
        grainDiscrepancies: 0, oldestLotAgeDays: null,
      })
    }
  }

  if (wantGrain) {
    const rawFilter: Record<string, unknown> = { orgId, active: true,
      category: category === 'all' ? { $in: ['grain', 'additive'] } : category }
    const [mats, onHand, windowedLedger, openLots, discFlags] = await Promise.all([
      RawMaterial.find(rawFilter).select('name unit unitCost category varietyKey').lean(),
      onHandByRawMaterial(orgId),
      RawMaterialLedger.find({ orgId, createdAt: { $gte: new Date(fromT) }, lotTransfer: { $ne: true } }).select('rawMaterialId delta reason').lean(),
      GrainLot.find({ orgId, status: 'open' }).select('rawMaterialId receivedAt').lean(),
      SystemFlag.find({ orgId, type: 'stock_discrepancy', source: 'consumption', createdAt: { $gte: new Date(fromT) } })
        .select('payload').lean(),
    ])
    const folded = foldWindowed(
      (windowedLedger as any[]).map(r => ({ key: String(r.rawMaterialId), delta: Number(r.delta) || 0, reason: String(r.reason) })),
    )
    // Oldest still-open lot per raw material → age in days.
    const oldestLot = new Map<string, number>()
    for (const lot of openLots as any[]) {
      const k = String(lot.rawMaterialId)
      const t = lot.receivedAt ? new Date(lot.receivedAt).getTime() : now.getTime()
      oldestLot.set(k, Math.min(oldestLot.get(k) ?? Infinity, t))
    }
    // Map discrepancy flags → grain variety via their job, then → the RawMaterial the product actually
    // draws from (ProductConfig.rawMaterialId). Attributing by varietyKey === grainVariety mis-files the
    // count onto no material for products whose key differs from their material's (e.g. besan→chana-dal).
    const jobIds = [...new Set((discFlags as any[]).map(f => f?.payload?.jobId).filter(Boolean).map(String))]
    const jobs = jobIds.length
      ? await ProductionJob.find({ _id: { $in: jobIds }, orgId }).select('grainVariety').lean()
      : []
    const varietyByJob = new Map<string, string>((jobs as any[]).map(j => [String(j._id), String(j.grainVariety ?? '')]))
    const rawIdByVariety = await rawMaterialIdByVariety(orgId, [...varietyByJob.values()])
    const discByRawId = new Map<string, number>()
    for (const f of discFlags as any[]) {
      const jid = f?.payload?.jobId ? String(f.payload.jobId) : ''
      const v = varietyByJob.get(jid)
      const rawId = v ? rawIdByVariety.get(v) : undefined
      if (rawId) discByRawId.set(rawId, (discByRawId.get(rawId) ?? 0) + 1)
    }
    for (const m of mats as any[]) {
      const id = String(m._id)
      const oldestT = oldestLot.get(id)
      aggs.push({
        materialId: id, name: String(m.name), category: (m.category === 'additive' ? 'additive' : 'grain'),
        unit: String(m.unit || 'kg'), unitCost: m.unitCost != null ? Number(m.unitCost) : null,
        onHand: onHand[id] ?? 0, purchasedW: folded.purchasedW.get(id) ?? 0,
        consumedW: folded.consumedW.get(id) ?? 0, scrapW: folded.scrapW.get(id) ?? 0,
        onOrder: onOrderByMat.get(id) ?? 0, usageTracked: true,
        grainDiscrepancies: discByRawId.get(id) ?? 0,
        oldestLotAgeDays: oldestT != null && isFinite(oldestT) ? Math.floor((now.getTime() - oldestT) / DAY) : null,
      })
    }
  }

  // Consumables — purchases view. No waste flags: just purchased + on-order + spend, one row per
  // consumable that saw any purchase or has anything on order in the window.
  if (wantConsumable) {
    const [mats, windowedLedger] = await Promise.all([
      Consumable.find({ orgId, active: true }).select('name unit unitCost').lean(),
      ConsumableLedger.find({ orgId, createdAt: { $gte: new Date(fromT) } }).select('consumableId delta reason').lean(),
    ])
    const folded = foldWindowed(
      (windowedLedger as any[]).map(r => ({ key: String(r.consumableId), delta: Number(r.delta) || 0, reason: String(r.reason) })),
    )
    const purchaseRows: MaterialWasteRow[] = []
    let onOrderQtyAll = 0, onOrderValueAll = 0
    for (const m of mats as any[]) {
      const id = String(m._id)
      const purchased = folded.purchasedW.get(id) ?? 0
      const onOrder = onOrderByMat.get(id) ?? 0
      const cost = m.unitCost != null && Number(m.unitCost) > 0 ? Number(m.unitCost) : null
      onOrderQtyAll += onOrder
      if (cost) onOrderValueAll += onOrder * cost
      if (purchased <= 0 && onOrder <= 0) continue
      const purchaseValue = moneyVisible && cost != null ? r0(purchased * cost) : null
      purchaseRows.push({
        materialId: id, name: String(m.name), category: 'consumable', unit: String(m.unit || 'pieces'),
        purchased: r1(purchased), consumed: 0, onHand: 0, onOrder: r1(onOrder),
        daysOfCover: null, flags: [], wasteValue: purchaseValue, rankQty: purchased, purchaseValue,
      })
    }
    purchaseRows.sort((x, y) => moneyVisible ? (y.purchaseValue ?? 0) - (x.purchaseValue ?? 0) : y.purchased - x.purchased)
    const totalPurchasedValue = moneyVisible ? purchaseRows.reduce((s, r) => s + (r.purchaseValue ?? 0), 0) : null
    return {
      windowDays, category, view, moneyVisible, generatedAt: now.toISOString(),
      rows: purchaseRows, scanned: purchaseRows.length,
      kpis: {
        excessPurchasingValue: null, excessPurchasingCount: 0,
        deadStockValue: null, staleCount: 0,
        overConsumeValue: null, overConsumeCount: 0,
        onOrderValue: moneyVisible ? r0(onOrderValueAll) : null, onOrderQty: r0(onOrderQtyAll),
        totalPurchasedValue, purchasedCount: purchaseRows.length,
      },
    }
  }

  // Waste view (grain / additive / packing / all).
  const rows: MaterialWasteRow[] = []
  for (const a of aggs) {
    const row = evaluateWaste(a, windowDays, moneyVisible)
    if (row) rows.push(row)
  }
  // Sort by ₹ impact desc when money is visible, else by the offending quantity.
  rows.sort((x, y) => moneyVisible ? (y.wasteValue ?? 0) - (x.wasteValue ?? 0) : y.rankQty - x.rankQty)

  // On-order KPI across ALL materials in scope (not only flagged ones).
  let onOrderQtyAll = 0, onOrderValueAll = 0
  for (const a of aggs) {
    onOrderQtyAll += a.onOrder
    if (a.unitCost && a.unitCost > 0) onOrderValueAll += a.onOrder * a.unitCost
  }

  return {
    windowDays,
    category,
    view,
    moneyVisible,
    generatedAt: now.toISOString(),
    rows,
    kpis: summarizeKpis(rows, moneyVisible ? r0(onOrderValueAll) : null, r0(onOrderQtyAll), moneyVisible),
    scanned: aggs.length,
  }
}

export interface TrendBucket { weekStart: string; purchased: number; consumed: number; cumPurchased: number; cumConsumed: number }
export interface MaterialTrend { materialId: string; name: string; unit: string; category: WasteCategory; buckets: TrendBucket[] }

// DB: weekly purchase-vs-consumption for ONE material over the last `weeks` weeks (default 12) — powers
// the row-expand trend chart. Resolves the material across the three ledgers by id.
export async function computeMaterialTrend(
  orgId: string, materialId: string, weeks = 12,
): Promise<MaterialTrend | null> {
  const nWeeks = Math.min(52, Math.max(4, Math.floor(weeks) || 12))
  const now = new Date()
  const fromT = now.getTime() - nWeeks * 7 * DAY

  // Which ledger owns this id? Try packing → raw → consumable.
  let name = '', unit = '', category: WasteCategory = 'packing'
  let deltas: { delta: number; reason: string; createdAt: Date }[] = []

  const pm = await PackingMaterial.findOne({ orgId, _id: materialId }).select('name unit').lean() as any
  if (pm) {
    name = String(pm.name); unit = String(pm.unit || 'pieces'); category = 'packing'
    deltas = (await MaterialLedger.find({ orgId, materialId }).select('delta reason createdAt').lean() as any[])
      .map(r => ({ delta: Number(r.delta) || 0, reason: String(r.reason), createdAt: r.createdAt }))
  } else {
    const rm = await RawMaterial.findOne({ orgId, _id: materialId }).select('name unit category').lean() as any
    if (rm) {
      name = String(rm.name); unit = String(rm.unit || 'kg'); category = rm.category === 'additive' ? 'additive' : 'grain'
      deltas = (await RawMaterialLedger.find({ orgId, rawMaterialId: materialId, lotTransfer: { $ne: true } }).select('delta reason createdAt').lean() as any[])
        .map(r => ({ delta: Number(r.delta) || 0, reason: String(r.reason), createdAt: r.createdAt }))
    } else {
      const cm = await Consumable.findOne({ orgId, _id: materialId }).select('name unit').lean() as any
      if (!cm) return null
      name = String(cm.name); unit = String(cm.unit || 'pieces'); category = 'consumable'
      deltas = (await ConsumableLedger.find({ orgId, consumableId: materialId }).select('delta reason createdAt').lean() as any[])
        .map(r => ({ delta: Number(r.delta) || 0, reason: String(r.reason), createdAt: r.createdAt }))
    }
  }

  // Week buckets: index 0 is the oldest week, nWeeks-1 the current week.
  const weekMs = 7 * DAY
  const buckets: TrendBucket[] = []
  for (let i = 0; i < nWeeks; i++) {
    buckets.push({ weekStart: new Date(fromT + i * weekMs).toISOString(), purchased: 0, consumed: 0, cumPurchased: 0, cumConsumed: 0 })
  }
  for (const d of deltas) {
    const t = d.createdAt instanceof Date ? d.createdAt.getTime() : new Date(d.createdAt).getTime()
    if (t < fromT || t > now.getTime()) continue
    const idx = Math.min(nWeeks - 1, Math.floor((t - fromT) / weekMs))
    if (d.delta > 0 && RECEIPT_REASONS.has(d.reason)) buckets[idx].purchased += d.delta
    else if (d.delta < 0) buckets[idx].consumed += -d.delta
  }
  let cp = 0, cc = 0
  for (const b of buckets) {
    b.purchased = r1(b.purchased); b.consumed = r1(b.consumed)
    cp += b.purchased; cc += b.consumed
    b.cumPurchased = r1(cp); b.cumConsumed = r1(cc)
  }
  return { materialId, name, unit, category, buckets }
}
