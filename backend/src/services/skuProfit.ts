// computeSkuProfitReport — the SKU-first profit-opportunity report behind GET /reports/sku-profit.
//
// Two bases over an arbitrary date range:
//  ordered    — the CLIENT ORDER BOOK (PoDraft lines, statuses review/created/completed) by dispatch
//               target date. See docs/superpowers/specs/2026-08-17-sku-profit-opportunity-design.md.
//  dispatched — what actually shipped (Challan lines with DISPATCHED_STATUSES) by dispatchedAt, at the
//               invoiced price. Does NOT tie to the MIS: that is GRN-basis (accepted units, held until a
//               GRN arrives); this counts everything dispatched, GRN or not.
// Both reuse the per-unit cost helpers from services/mis.ts (rawCostForKg/repackCostForKg/blendCostForKg/
// packingCostPerUnit) and carry no logistics/payroll/opex allocation: revenue − raw − packing is the
// whole story.
//
// Prices apply FORWARD from the day they change (Tahsin 2026-12-09): each line is costed at the latest
// grain/packing price on or before ITS OWN date (a dispatch's dispatchedAt, an order's dispatch target),
// not at the end of the window. So a new lot price moves every dispatch from that day on, and none before
// it; an order dated in the future takes today's latest price. The MIS (pnl.ts) costs dispatches the same way.
//
// Same data-gap discipline as mis.ts/pnl.ts: a line with no price, no cost master, or a ₹0 cost
// master is EXCLUDED from every total and reported in costGapFlags — never silently booked as ₹0,
// which would make a real data gap misread as "this SKU is a loss."

import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductionJob from '../models/ProductionJob'
import {
  getConfigByVariety, costAsOf, rawCostForKg, repackCostForKg, blendCostForKg, packingCostPerUnit, outsourcedCostForUnits, CostGapFlag, CostWarning,
} from './mis'
import { shortNameMap } from './clientShortNames'
import PlannerProduct from '../models/PlannerProduct'
import PlannerFamily from '../models/PlannerFamily'
import { skuCategory } from './skuCategory'

const DEMAND_STATUSES = ['review', 'created', 'completed'] as const

export type SkuProfitBasis = 'ordered' | 'dispatched'

// Dispatched basis only. Approximate by construction: shipped is dated by dispatchedAt and ordered by
// the PO's dispatch target, so a shipment can belong to an order outside the window (it can pass 100%).
// Counts ALL shipped and ordered units, including lines a cost gap keeps out of `units` and revenue: a
// missing price is not a short shipment. shippedPct is a 0-1 ratio, null when nothing was ordered.
export interface SkuProfitShipped { orderedUnits: number; shippedUnits: number; shippedPct: number | null }

export interface SkuProfitClientRow extends Partial<SkuProfitShipped> {
  clientGstin: string; clientName: string; clientShortName: string | null
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
export interface SkuProfitRow extends Partial<SkuProfitShipped> {
  // clientSku is the row's main code (most units); clientSkus lists every code merged into it — see skuGroups.
  clientSku: string; clientSkus: string[]; productLabel: string; packSizeGrams: number
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]
}
export interface SkuProfitTotals extends Partial<SkuProfitShipped> { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
export interface SkuProfitClientOption { clientGstin: string; clientName: string; clientShortName: string | null }
// Ordered in the window with nothing shipped in it: 0% with no row to show it on.
export interface SkuProfitUnshipped { clientSku: string; productLabel: string; packSizeGrams: number; orderedUnits: number }
// Profit grouped by product category (services/skuCategory.ts: Task Planner family first, flours split
// wheat / non-wheat by grain). Built from the same per-client cells as the SKU rows, so the categories
// sum to the report totals.
export interface SkuProfitCategory { category: string; units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number; skuCount: number }
export interface SkuProfitReport { basis: SkuProfitBasis; orderedNotShipped?: SkuProfitUnshipped[]; skus: SkuProfitRow[]; categories: SkuProfitCategory[]; totals: SkuProfitTotals; costGapFlags: CostGapFlag[]; costWarnings: CostWarning[]; clients: SkuProfitClientOption[] }

// A GSTIN's PAN (chars 3-12) names the company behind it: FirstClub's Bangalore and Hyderabad GSTINs share one.
const panOf = (gstin: string) => (gstin.length === 15 ? gstin.slice(2, 12) : gstin)

// Which client SKU codes are one product for this report (Tahsin 2026-11-23): codes ONE client company uses for
// the same product of ours (same confirmed ourSku) — e.g. FirstClub's two Sharbati Atta 1kg codes. Never across
// clients: Hyperpure's code for a product stays its own row beside FirstClub's. Returns clientSku → group id
// (union-find over codes; a code shared by several clients, as before, is still one row).
async function skuGroups(orgId: string): Promise<(sku: string) => string> {
  const maps = await ClientSkuMapping.find({ orgId, status: 'confirmed', ourSku: { $nin: [null, ''] } }).select('clientGstin clientSku ourSku').lean() as any[]
  const parent = new Map<string, string>()
  const find = (x: string): string => { let r = x; while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!; if (r !== x) parent.set(x, r); return r }
  const firstByProduct = new Map<string, string>()
  for (const m of maps) {
    if (!m.clientSku) continue
    const key = `${panOf(m.clientGstin || '')}::${m.ourSku}`
    const first = firstByProduct.get(key)
    if (!first) { firstByProduct.set(key, m.clientSku); continue }
    const a = find(first), b = find(m.clientSku)
    if (a !== b) parent.set(b, a)
  }
  return find
}

const margin = (revenue: number, cost: number) => (revenue > 0 ? (revenue - cost) / revenue : 0)

interface Cell { clientGstin: string; clientName: string; clientSku: string; productLabel: string; packSizeGrams: number; units: number; revenue: number; rawCost: number; packingCost: number }

// One line to cost, whichever source it came from. Ordered reads these off the PoDraft line; Dispatched
// resolves variety/mode the way pnl.ts computeBase does, because a Challan line carries neither.
interface CostLine {
  gstin: string; clientName: string; clientSku: string; productLabel: string; packSizeGrams: number
  units: number; price: number | null; finishedKg: number
  variety: string | undefined; job: any; productionMode: string | undefined
  on: Date | null   // picks the packing list in force (an order's dispatch target, a dispatch's date)
  unconfirmed: boolean   // no confirmed SKU mapping, but one awaiting confirmation — see CostGapFlag
}

// A warning shows the product's name; a label that is only the SKU code says nothing, so it is left off.
const named = (l: CostLine) => ({
  ...(l.productLabel && l.productLabel !== l.clientSku ? { productLabel: l.productLabel } : {}),
  ...(l.packSizeGrams ? { packSizeGrams: l.packSizeGrams } : {}),
})

const shippedRatio = (shipped: number, ordered: number) => (ordered > 0 ? shipped / ordered : null)

// clientGstin, when given (one GSTIN or several), scopes the whole report (cells + gap/warning flags) to those clients —
// but the `clients` option list is always built from the UNFILTERED window, so the dropdown never
// loses entries the user could pick next.
export async function computeSkuProfitReport(orgId: string, from: Date, to: Date, clientGstin?: string | string[], basis: SkuProfitBasis = 'ordered'): Promise<SkuProfitReport> {
  const [allDrafts, shortNames] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: DEMAND_STATUSES }, dispatchTargetDate: { $gte: from, $lt: to } })
      .select('poNumber clientGstin clientName dispatchTargetDate lines sourcePos.poNumber sourcePos.clientGstin sourcePos.lines.clientSku sourcePos.lines.qty').lean()
      .then(r => withoutVoid(orgId, r)) as Promise<any[]>,
    shortNameMap(orgId),
  ])
  const allChallans: any[] = basis === 'dispatched'
    ? await Challan.find({ orgId, status: { $in: [...DISPATCHED_STATUSES] }, dispatchedAt: { $gte: from, $lt: to } })
      .select('clientGstin clientName dispatchedAt lines').lean()
    : []

  // Dispatched lists clients from both sources, so a client with orders but no shipment stays selectable.
  const clientOptions = new Map<string, string>()
  for (const d of [...allDrafts, ...allChallans]) clientOptions.set(d.clientGstin || '', d.clientName || d.clientGstin || '')
  const clients: SkuProfitClientOption[] = [...clientOptions.entries()]
    .map(([gstin, name]) => ({ clientGstin: gstin, clientName: name, clientShortName: shortNames.get(gstin) ?? null }))
    .sort((a, b) => a.clientName.localeCompare(b.clientName))

  const scope = new Set((Array.isArray(clientGstin) ? clientGstin : clientGstin ? [clientGstin] : []).filter(Boolean))
  const inScope = (d: any) => scope.size === 0 || scope.has(d.clientGstin || '')
  const drafts = allDrafts.filter(inScope)
  const challans = allChallans.filter(inScope)

  const lines: CostLine[] = []
  // Dispatched only. A dispatch recorded from a GRN saves no product name, so a row takes the first name
  // it can find: any dispatch line for that client + SKU, then the mapping, then a PO line in the window.
  const nameByKey = new Map<string, string>()
  if (basis === 'ordered') {
    // Costed by the CURRENT confirmed mapping, as Dispatched is. A PO line snapshots grainVariety at creation,
    // so a PO raised before the SKU was linked to its recipe carries null (or a stale key, e.g. 'besan' for a
    // premix) and would drop out as uncosted. The line's own values are the fallback when there is no mapping.
    const allMaps = await ClientSkuMapping.find({ orgId }).select('clientGstin clientSku grainVariety productionMode status').lean() as any[]
    const mapByKey = new Map(allMaps.filter(m => m.status === 'confirmed').map(m => [`${m.clientGstin}::${m.clientSku}`, m]))
    const pendingKeys = new Set(allMaps.filter(m => m.status !== 'confirmed').map(m => `${m.clientGstin}::${m.clientSku}`))
    for (const d of drafts) {
      const gstin: string = d.clientGstin || ''
      for (const l of d.lines || []) {
        const units = l.qty || 0
        const map = mapByKey.get(`${gstin}::${l.clientSku}`)
        const variety = map?.grainVariety || l.grainVariety
        lines.push({
          gstin, clientName: d.clientName || gstin, clientSku: l.clientSku, productLabel: l.productLabel || l.clientSku, packSizeGrams: l.packSizeGrams || 0,
          units, price: l.unitPrice ?? null, finishedKg: units * ((l.packSizeGrams || 0) / 1000),
          variety, job: { grainVariety: variety }, productionMode: map?.productionMode || l.productionMode, on: d.dispatchTargetDate ?? null,
          unconfirmed: !map && pendingKeys.has(`${gstin}::${l.clientSku}`),
        })
      }
    }
  } else {
    const skuMaps = await ClientSkuMapping.find({ orgId }).select('clientGstin clientSku grainVariety productionMode productLabel packSizeGrams status').lean() as any[]
    // Costing trusts confirmed mappings only, as computeBase does. Display can use a pending one's name.
    const mapBySku = new Map(skuMaps.filter(m => m.status === 'confirmed').map(m => [`${m.clientGstin}::${m.clientSku}`, m]))
    const anyMapBySku = new Map(skuMaps.map(m => [`${m.clientGstin}::${m.clientSku}`, m]))
    // A "name" that is just the SKU code names nothing, so it never blocks a real one further down.
    const addName = (key: string, name: unknown) => { if (name && !nameByKey.has(key) && String(name) !== key.split('::')[1]) nameByKey.set(key, String(name)) }
    for (const c of challans) for (const l of c.lines || []) addName(`${c.clientGstin || ''}::${l.clientSku}`, l.productLabel)
    for (const m of skuMaps) addName(`${m.clientGstin}::${m.clientSku}`, m.productLabel)
    for (const d of drafts) for (const l of d.lines || []) addName(`${d.clientGstin || ''}::${l.clientSku}`, l.productLabel)
    const jobIds = new Set<string>()
    for (const c of challans) for (const l of c.lines || []) if (l.jobId) jobIds.add(String(l.jobId))
    const jobs = jobIds.size ? await ProductionJob.find({ orgId, _id: { $in: [...jobIds] } }).select('grainVariety').lean() as any[] : []
    const jobById = new Map(jobs.map(j => [String(j._id), j]))
    for (const c of challans) {
      const gstin: string = c.clientGstin || ''
      for (const l of c.lines || []) {
        const key = `${gstin}::${l.clientSku}`
        const map = mapBySku.get(key)
        const job = l.jobId ? jobById.get(String(l.jobId)) : undefined
        lines.push({
          gstin, clientName: c.clientName || gstin, clientSku: l.clientSku, productLabel: nameByKey.get(key) || l.clientSku, packSizeGrams: l.packSizeGrams || anyMapBySku.get(key)?.packSizeGrams || 0,
          units: l.dispatchedUnits || 0, price: Number(l.unitSellPrice) || 0, finishedKg: l.dispatchedWeightKg || 0,
          variety: job?.grainVariety ?? map?.grainVariety, job, productionMode: map?.productionMode, on: c.dispatchedAt ?? null,
          unconfirmed: !map && anyMapBySku.has(key),
        })
      }
    }
  }

  const cfgCache = new Map<string, any>()
  const costCache = new Map<string, { cost: number; found: boolean }>()
  const rmCache = new Map<string, any>()
  const bomCache = new Map<string, number>()
  const cells = new Map<string, Cell>()
  const costGapByKey = new Map<string, CostGapFlag>()
  const costWarnByKey = new Map<string, CostWarning>()

  for (const l of lines) {
    const { gstin, clientName, units, price, finishedKg } = l
    if (units <= 0) continue
    const cfg = await getConfigByVariety(orgId, l.variety, cfgCache)
    // Dispatch-only (outsourced) SKUs arrive packed: costed per unit from their white-label receipt.
    const isOutsourced = l.productionMode === 'outsourced'
    const isRepack = l.productionMode === 'repack'
    const isAssemblyBlend = !isRepack && (cfg?.productType === 'blend' || (!!cfg?.blendRecipe?.length && !cfg?.milledRecipe?.length))
    // Priced as at the line's own date — see costAsOf and the header.
    const asOf = costAsOf(l.on, to)
    const rawResult = isOutsourced
      ? await outsourcedCostForUnits(orgId, l.clientSku, units, costCache, asOf)
      : isRepack
      ? await repackCostForKg(orgId, cfg, costCache, finishedKg, asOf)
      : isAssemblyBlend
        ? await blendCostForKg(orgId, cfg, cfgCache, costCache, rmCache, finishedKg, asOf)
        : await rawCostForKg(orgId, l.job, cfg, cfgCache, costCache, rmCache, finishedKg, asOf)
    const packPerUnit = await packingCostPerUnit(orgId, l.clientSku, bomCache, asOf, l.on)

    const unpriced = price === null || price === 0
    const zeroWeight = !isOutsourced && units > 0 && finishedKg <= 0
    const costed = isOutsourced ? units > 0 : finishedKg > 0   // outsourced cost is per unit, weight-free
    const uncosted = zeroWeight || (costed && !rawResult.found)
    const zeroRaw = costed && rawResult.found && rawResult.cost === 0
    const key = `${gstin}::${l.clientSku}`
    if (unpriced || uncosted || zeroRaw) {
      const reason: CostGapFlag['reason'] = unpriced ? 'unpriced' : uncosted ? (l.unconfirmed ? 'unconfirmed_mapping' : 'uncosted') : 'zero_raw_cost'
      const netRevenue = units * (price ?? 0)
      const existing = costGapByKey.get(key)
      if (existing) { existing.units += units; existing.netRevenue += netRevenue }
      else costGapByKey.set(key, { channel: gstin, clientName, sku: l.clientSku, ...named(l), units, netRevenue, reason })
      continue
    }

    // Non-excluding: zero packing cost (missing/unpriced BOM) — the line still counts, this just
    // flags the gap so someone wires up the SKU's BOM. Mirrors pnl.ts's identical costWarnByKey rule.
    if (units > 0 && packPerUnit === 0 && !isOutsourced) {   // arrives packed — no BOM expected
      const existing = costWarnByKey.get(key)
      if (existing) existing.units += units
      else costWarnByKey.set(key, { channel: gstin, clientName, sku: l.clientSku, ...named(l), units, reason: 'zero_packing' })
    }

    const cell = cells.get(key) ?? { clientGstin: gstin, clientName, clientSku: l.clientSku, productLabel: l.productLabel, packSizeGrams: l.packSizeGrams, units: 0, revenue: 0, rawCost: 0, packingCost: 0 }
    cell.units += units
    cell.revenue += units * (price as number)
    cell.rawCost += rawResult.cost
    cell.packingCost += packPerUnit * units
    cells.set(key, cell)
  }

  const groupOf = await skuGroups(orgId)
  type Acc = { units: number; revenue: number; rawCost: number; packingCost: number }
  const bySku = new Map<string, Acc & { productLabel: string; packSizeGrams: number; codeUnits: Map<string, number>; codeLabel: Map<string, string>; clients: Map<string, Acc & { clientGstin: string; clientName: string }> }>()
  for (const c of cells.values()) {
    const g = groupOf(c.clientSku)
    const row = bySku.get(g) ?? { productLabel: c.productLabel, packSizeGrams: c.packSizeGrams, units: 0, revenue: 0, rawCost: 0, packingCost: 0, codeUnits: new Map(), codeLabel: new Map(), clients: new Map() }
    if (!row.packSizeGrams) row.packSizeGrams = c.packSizeGrams
    row.units += c.units; row.revenue += c.revenue; row.rawCost += c.rawCost; row.packingCost += c.packingCost
    row.codeUnits.set(c.clientSku, (row.codeUnits.get(c.clientSku) ?? 0) + c.units)
    if (c.productLabel && c.productLabel !== c.clientSku && !row.codeLabel.has(c.clientSku)) row.codeLabel.set(c.clientSku, c.productLabel)
    // One client row per GSTIN: a client using two merged codes is still one client.
    const cl = row.clients.get(c.clientGstin) ?? { clientGstin: c.clientGstin, clientName: c.clientName, units: 0, revenue: 0, rawCost: 0, packingCost: 0 }
    cl.units += c.units; cl.revenue += c.revenue; cl.rawCost += c.rawCost; cl.packingCost += c.packingCost
    row.clients.set(c.clientGstin, cl)
    bySku.set(g, row)
  }

  const skus: SkuProfitRow[] = [...bySku.entries()].map(([g, r]) => {
    const clientSkus = [...r.codeUnits.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([code]) => code)
    const clientSku = clientSkus[0]
    // The main code's name, else any code's (a GRN-recorded line may only carry the code).
    const productLabel = r.codeLabel.get(clientSku) ?? [...r.codeLabel.values()][0] ?? r.productLabel
    const clients: SkuProfitClientRow[] = [...r.clients.values()].map(c => ({ ...c, clientShortName: shortNames.get(c.clientGstin) ?? null, profit: c.revenue - c.rawCost - c.packingCost, marginPct: margin(c.revenue, c.rawCost + c.packingCost) }))
    return { clientSku, clientSkus, productLabel, packSizeGrams: r.packSizeGrams, units: r.units, revenue: r.revenue, rawCost: r.rawCost, packingCost: r.packingCost, clients, profit: r.revenue - r.rawCost - r.packingCost, marginPct: margin(r.revenue, r.rawCost + r.packingCost) }
  }).sort((a, b) => b.profit - a.profit)

  const totals: SkuProfitTotals = skus.reduce((t, r) => ({
    units: t.units + r.units, revenue: t.revenue + r.revenue, rawCost: t.rawCost + r.rawCost, packingCost: t.packingCost + r.packingCost, profit: 0, marginPct: 0,
  }), { units: 0, revenue: 0, rawCost: 0, packingCost: 0, profit: 0, marginPct: 0 })
  totals.profit = totals.revenue - totals.rawCost - totals.packingCost
  totals.marginPct = margin(totals.revenue, totals.rawCost + totals.packingCost)

  const categories = await categoryRollup(orgId, [...cells.values()])
  const base = { basis, skus, categories, totals, costGapFlags: [...costGapByKey.values()], costWarnings: [...costWarnByKey.values()], clients }
  if (basis === 'ordered') return base

  // Tallied from the raw lines, ahead of any cost-gap exclusion — see SkuProfitShipped.
  const orderedByKey = new Map<string, number>()
  const orderedBySku = new Map<string, SkuProfitUnshipped>()
  for (const d of drafts) {
    for (const l of d.lines || []) {
      const qty = l.qty || 0
      if (qty <= 0) continue
      const g = groupOf(l.clientSku)
      const key = `${d.clientGstin || ''}::${g}`
      orderedByKey.set(key, (orderedByKey.get(key) ?? 0) + qty)
      const sku = orderedBySku.get(g) ?? { clientSku: l.clientSku, productLabel: l.productLabel || nameByKey.get(`${d.clientGstin || ''}::${l.clientSku}`) || l.clientSku, packSizeGrams: l.packSizeGrams || 0, orderedUnits: 0 }
      sku.orderedUnits += qty
      orderedBySku.set(g, sku)
    }
  }
  const shippedByKey = new Map<string, number>()
  const shippedBySku = new Map<string, number>()
  for (const l of lines) {
    if (l.units <= 0) continue
    const g = groupOf(l.clientSku)
    const key = `${l.gstin}::${g}`
    shippedByKey.set(key, (shippedByKey.get(key) ?? 0) + l.units)
    shippedBySku.set(g, (shippedBySku.get(g) ?? 0) + l.units)
  }
  for (const row of skus) {
    const g = groupOf(row.clientSku)
    const orderedUnits = orderedBySku.get(g)?.orderedUnits ?? 0
    const shippedUnits = shippedBySku.get(g) ?? 0
    Object.assign(row, { orderedUnits, shippedUnits, shippedPct: shippedRatio(shippedUnits, orderedUnits) })
    for (const c of row.clients) {
      const key = `${c.clientGstin}::${g}`
      const cOrdered = orderedByKey.get(key) ?? 0
      const cShipped = shippedByKey.get(key) ?? 0
      Object.assign(c, { orderedUnits: cOrdered, shippedUnits: cShipped, shippedPct: shippedRatio(cShipped, cOrdered) })
    }
  }
  const sum = (m: Iterable<number>) => [...m].reduce((a, b) => a + b, 0)
  totals.orderedUnits = sum(orderedByKey.values())
  totals.shippedUnits = sum(shippedByKey.values())
  totals.shippedPct = shippedRatio(totals.shippedUnits, totals.orderedUnits)
  const orderedNotShipped = [...orderedBySku.entries()].filter(([g]) => !shippedBySku.has(g)).map(([, s]) => s).sort((a, b) => b.orderedUnits - a.orderedUnits)
  return { ...base, orderedNotShipped }
}

async function categoryRollup(orgId: string, cells: Cell[]): Promise<SkuProfitCategory[]> {
  if (cells.length === 0) return []
  const [maps, products, families] = await Promise.all([
    ClientSkuMapping.find({ orgId }).select('clientGstin clientSku ourSku onRolls grainVariety').lean() as Promise<any[]>,
    PlannerProduct.find({ orgId }).select('ourSku familyId').lean() as Promise<any[]>,
    PlannerFamily.find({ orgId }).select('name').lean() as Promise<any[]>,
  ])
  const mapByKey = new Map(maps.map(m => [`${m.clientGstin}::${m.clientSku}`, m]))
  const familyName = new Map(families.map(f => [String(f._id), f.name as string]))
  const familyByOurSku = new Map(products.filter(p => p.familyId).map(p => [p.ourSku as string, familyName.get(p.familyId)]))
  const categoryOf = (c: Cell) => {
    const m = mapByKey.get(`${c.clientGstin}::${c.clientSku}`)
    if (!m) return skuCategory(null, null)
    // An onRolls SKU is planned as its own '<ourSku>~roll' row (FFS-packed); fall back to the plain row either way.
    const roll = m.ourSku ? familyByOurSku.get(`${m.ourSku}~roll`) : undefined
    const plain = m.ourSku ? familyByOurSku.get(m.ourSku) : undefined
    return skuCategory(m.onRolls ? roll ?? plain : plain ?? roll, m.grainVariety)
  }
  const byCat = new Map<string, SkuProfitCategory & { skuSet: Set<string> }>()
  for (const c of cells) {
    const name = categoryOf(c)
    const g = byCat.get(name) ?? { category: name, units: 0, revenue: 0, rawCost: 0, packingCost: 0, profit: 0, marginPct: 0, skuCount: 0, skuSet: new Set<string>() }
    g.units += c.units; g.revenue += c.revenue; g.rawCost += c.rawCost; g.packingCost += c.packingCost
    g.skuSet.add(c.clientSku)
    byCat.set(name, g)
  }
  return [...byCat.values()]
    .map(({ skuSet, ...g }) => ({ ...g, skuCount: skuSet.size, profit: g.revenue - g.rawCost - g.packingCost, marginPct: margin(g.revenue, g.rawCost + g.packingCost) }))
    .sort((a, b) => b.profit - a.profit)
}
