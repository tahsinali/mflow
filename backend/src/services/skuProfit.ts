// computeSkuProfitReport — the SKU-first profit-opportunity report behind GET /reports/sku-profit.
//
// Demand-based, not dispatch-based: it costs the CLIENT ORDER BOOK (PoDraft lines, statuses
// review/created/completed) over an arbitrary date range, not actual Challan dispatches — see
// docs/superpowers/specs/2026-08-17-sku-profit-opportunity-design.md for why. Reuses the same
// per-unit cost helpers as services/pnl.ts (rawCostForKg/repackCostForKg/blendCostForKg/
// packingCostPerUnit, all from services/mis.ts) but loops over PoDraft instead of Challan, and
// carries no logistics/payroll/opex allocation — a demand line hasn't dispatched yet, so
// revenue − raw − packing is the whole story.
//
// Same data-gap discipline as mis.ts/pnl.ts: a line with no price, no cost master, or a ₹0 cost
// master is EXCLUDED from every total and reported in costGapFlags — never silently booked as ₹0,
// which would make a real data gap misread as "this SKU is a loss."

import PoDraft from '../models/PoDraft'
import {
  getConfigByVariety, rawCostForKg, repackCostForKg, blendCostForKg, packingCostPerUnit, outsourcedCostForUnits, CostGapFlag, CostWarning,
} from './mis'
import { shortNameMap } from './clientShortNames'

const DEMAND_STATUSES = ['review', 'created', 'completed'] as const

export interface SkuProfitClientRow {
  clientGstin: string; clientName: string; clientShortName: string | null
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
export interface SkuProfitRow {
  clientSku: string; productLabel: string; packSizeGrams: number
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]
}
export interface SkuProfitTotals { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
export interface SkuProfitClientOption { clientGstin: string; clientName: string; clientShortName: string | null }
export interface SkuProfitReport { skus: SkuProfitRow[]; totals: SkuProfitTotals; costGapFlags: CostGapFlag[]; costWarnings: CostWarning[]; clients: SkuProfitClientOption[] }

const margin = (revenue: number, cost: number) => (revenue > 0 ? (revenue - cost) / revenue : 0)

interface Cell { clientGstin: string; clientName: string; clientSku: string; productLabel: string; packSizeGrams: number; units: number; revenue: number; rawCost: number; packingCost: number }

// clientGstin, when given, scopes the whole report (cells + gap/warning flags) to that one client —
// but the `clients` option list is always built from the UNFILTERED window, so the dropdown never
// loses entries the user could pick next.
export async function computeSkuProfitReport(orgId: string, from: Date, to: Date, clientGstin?: string): Promise<SkuProfitReport> {
  const [allDrafts, shortNames] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: DEMAND_STATUSES }, dispatchTargetDate: { $gte: from, $lt: to } })
      .select('clientGstin clientName lines').lean() as Promise<any[]>,
    shortNameMap(orgId),
  ])

  const clientOptions = new Map<string, string>()
  for (const d of allDrafts) clientOptions.set(d.clientGstin || '', d.clientName || d.clientGstin || '')
  const clients: SkuProfitClientOption[] = [...clientOptions.entries()]
    .map(([gstin, name]) => ({ clientGstin: gstin, clientName: name, clientShortName: shortNames.get(gstin) ?? null }))
    .sort((a, b) => a.clientName.localeCompare(b.clientName))

  const drafts = clientGstin ? allDrafts.filter(d => (d.clientGstin || '') === clientGstin) : allDrafts

  const cfgCache = new Map<string, any>()
  const costCache = new Map<string, { cost: number; found: boolean }>()
  const rmCache = new Map<string, any>()
  const bomCache = new Map<string, number>()
  const cells = new Map<string, Cell>()
  const costGapByKey = new Map<string, CostGapFlag>()
  const costWarnByKey = new Map<string, CostWarning>()

  for (const d of drafts) {
    const gstin: string = d.clientGstin || ''
    const clientName: string = d.clientName || gstin
    for (const l of d.lines || []) {
      const units = l.qty || 0
      if (units <= 0) continue
      const price: number | null = l.unitPrice ?? null
      const cfg = await getConfigByVariety(orgId, l.grainVariety, cfgCache)
      // Dispatch-only (outsourced) SKUs arrive packed: costed per unit from their white-label receipt.
      const isOutsourced = l.productionMode === 'outsourced'
      const isRepack = l.productionMode === 'repack'
      const isAssemblyBlend = !isRepack && (cfg?.productType === 'blend' || (!!cfg?.blendRecipe?.length && !cfg?.milledRecipe?.length))
      const finishedKg = units * ((l.packSizeGrams || 0) / 1000)
      // Priced as at the end of the reported window, not "now" — see latestGrainCost.
      const rawResult = isOutsourced
        ? await outsourcedCostForUnits(orgId, l.clientSku, units, costCache, to)
        : isRepack
        ? await repackCostForKg(orgId, cfg, costCache, finishedKg, to)
        : isAssemblyBlend
          ? await blendCostForKg(orgId, cfg, cfgCache, costCache, rmCache, finishedKg, to)
          : await rawCostForKg(orgId, { grainVariety: l.grainVariety }, cfg, cfgCache, costCache, rmCache, finishedKg, to)
      const packPerUnit = await packingCostPerUnit(orgId, l.clientSku, bomCache, to)

      const unpriced = price === null || price === 0
      const zeroWeight = !isOutsourced && units > 0 && finishedKg <= 0
      const costed = isOutsourced ? units > 0 : finishedKg > 0   // outsourced cost is per unit, weight-free
      const uncosted = zeroWeight || (costed && !rawResult.found)
      const zeroRaw = costed && rawResult.found && rawResult.cost === 0
      const key = `${gstin}::${l.clientSku}`
      if (unpriced || uncosted || zeroRaw) {
        const reason: CostGapFlag['reason'] = unpriced ? 'unpriced' : uncosted ? 'uncosted' : 'zero_raw_cost'
        const netRevenue = units * (price ?? 0)
        const existing = costGapByKey.get(key)
        if (existing) { existing.units += units; existing.netRevenue += netRevenue }
        else costGapByKey.set(key, { channel: gstin, clientName, sku: l.clientSku, units, netRevenue, reason })
        continue
      }

      // Non-excluding: zero packing cost (missing/unpriced BOM) — the line still counts, this just
      // flags the gap so someone wires up the SKU's BOM. Mirrors pnl.ts's identical costWarnByKey rule.
      if (units > 0 && packPerUnit === 0 && !isOutsourced) {   // arrives packed — no BOM expected
        const existing = costWarnByKey.get(key)
        if (existing) existing.units += units
        else costWarnByKey.set(key, { channel: gstin, clientName, sku: l.clientSku, units, reason: 'zero_packing' })
      }

      const cell = cells.get(key) ?? { clientGstin: gstin, clientName, clientSku: l.clientSku, productLabel: l.productLabel || l.clientSku, packSizeGrams: l.packSizeGrams || 0, units: 0, revenue: 0, rawCost: 0, packingCost: 0 }
      cell.units += units
      cell.revenue += units * (price as number)
      cell.rawCost += rawResult.cost
      cell.packingCost += packPerUnit * units
      cells.set(key, cell)
    }
  }

  const bySku = new Map<string, { clientSku: string; productLabel: string; packSizeGrams: number; units: number; revenue: number; rawCost: number; packingCost: number; clients: SkuProfitClientRow[] }>()
  for (const c of cells.values()) {
    const clientProfit = c.revenue - c.rawCost - c.packingCost
    const row = bySku.get(c.clientSku) ?? { clientSku: c.clientSku, productLabel: c.productLabel, packSizeGrams: c.packSizeGrams, units: 0, revenue: 0, rawCost: 0, packingCost: 0, clients: [] }
    row.units += c.units; row.revenue += c.revenue; row.rawCost += c.rawCost; row.packingCost += c.packingCost
    row.clients.push({ clientGstin: c.clientGstin, clientName: c.clientName, clientShortName: shortNames.get(c.clientGstin) ?? null, units: c.units, revenue: c.revenue, rawCost: c.rawCost, packingCost: c.packingCost, profit: clientProfit, marginPct: margin(c.revenue, c.rawCost + c.packingCost) })
    bySku.set(c.clientSku, row)
  }

  const skus: SkuProfitRow[] = [...bySku.values()]
    .map(r => ({ ...r, profit: r.revenue - r.rawCost - r.packingCost, marginPct: margin(r.revenue, r.rawCost + r.packingCost) }))
    .sort((a, b) => b.profit - a.profit)

  const totals: SkuProfitTotals = skus.reduce((t, r) => ({
    units: t.units + r.units, revenue: t.revenue + r.revenue, rawCost: t.rawCost + r.rawCost, packingCost: t.packingCost + r.packingCost, profit: 0, marginPct: 0,
  }), { units: 0, revenue: 0, rawCost: 0, packingCost: 0, profit: 0, marginPct: 0 })
  totals.profit = totals.revenue - totals.rawCost - totals.packingCost
  totals.marginPct = margin(totals.revenue, totals.rawCost + totals.packingCost)

  return { skus, totals, costGapFlags: [...costGapByKey.values()], costWarnings: [...costWarnByKey.values()], clients }
}
