// computePnlReport — the detailed, common-size, per-channel MIS behind GET /reports/pnl.
//
// A 3-tier contribution-margin waterfall (CM1 → CM2 → EBITDA), itemized by the line taxonomy
// (pnlLines.ts) and reported PER REVENUE CHANNEL with a Combined = row-sum column. By-product Sales
// is a `credit` line — it adds to the subtotal instead of subtracting (see pnlLines.ts).
//
// Sourcing per line (see PnlLineDef.source):
//   computed raw/packing — per channel, from that channel's dispatched challans (reuses mis.ts).
//   staff                — wages/salary the bank paid in the month, one pool per role bucket (staffPay.ts).
//   expense              — one company-wide pool per misLine (Expense lines in the month).
//   manual               — base 0; the value comes from a saved MisOverride.
//
// Allocation rule (Tahsin): there is NO internal / zero-revenue column. Every cost not tied to a
// revenue channel — untagged production's raw/packing, and ALL company-wide pools (payroll +
// expenses) — is spread across the revenue channels PRO-RATA BY REVENUE (equally if revenue is 0).
// A saved override REPLACES a cell's computed base.

import mongoose from 'mongoose'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Expense from '../models/Expense'
import Organization from '../models/Organization'
import BankStatement from '../models/BankStatement'
import GrnReceipt from '../models/GrnReceipt'
import GrnDocument from '../models/GrnDocument'
import { istMonthRange } from './misMonth'
import { invoiceNoKeys } from './grnParse'
import { reimbursementsForMonth } from './reimbursementPay'
import { staffPayForMonth, STAFF_PAY_KEYS, type StaffPay } from './staffPay'
import { getOverrides, getUnloggedApplied } from './misOverride'
import {
  getConfigByVariety, costAsOf, rawCostForKg, repackCostForKg, blendCostForKg, packingCostPerUnit, outsourcedCostForUnits,
  CostGapFlag, CostWarning, UnmappedExpense,
} from './mis'
import { PNL_LINES, PnlTier } from './pnlLines'

const DISPATCHED = [...DISPATCHED_STATUSES]
const r0 = (n: number) => Math.round(n)

// The DTC channel (our storefront): a fixed column whose revenue, raw material and packaging are typed in each month.
export const DTC_KEY = 'dtc'
export const REVENUE_KEY = '__revenue__'      // the override key DTC revenue (GST-inclusive, as banked) is saved under
const DTC_GST_RATE = 0.05                      // flour; DTC revenue is split back to ex-GST at this rate

export interface PnlChannel { key: string; name: string }
// Bank money out with no tag: its own reconciliation row, costed under Others.
export const UNTAGGED_KEY = '__untagged__'
const UNTAGGED_LINE = 'sga_others'

// One category's bank-vs-MFlow shortfall for the month. `adjustment` is what was ADDED to the
// P&L pool for `misLine` — see the unlogged-expense block in computeBase for the rationale.
export interface UnloggedExpense {
  categoryKey: string; categoryLabel: string; misLine: string
  bankTotal: number; loggedTotal: number; adjustment: number
}
// Always present, so the UI can distinguish "nothing unlogged" from "no statement to check against".
export interface UnloggedBlock {
  statementsFound: number; accounts: string[]
  /** True when this month's adjustment is folded into the cost lines. Off until pulled in. */
  applied: boolean
  /** Σ adjustment — what WOULD be added when off, what IS added when on. */
  total: number; rows: UnloggedExpense[]
}
export interface PnlLineOut {
  key: string; label: string; tier: PnlTier | 'subtotal'; kind: 'line' | 'subtotal'
  manual: boolean; credit: boolean; cells: Record<string, number>; combined: number; pct: number; bps: number
}
// A GRN-backed dispatch line whose price on the client's GRN differs from the price we invoiced. Revenue stays
// at the invoiced price; this is the cross-check that says when the two have drifted apart (Tahsin 2026-11-05).
// A GRN that prints no GST % (FirstClub) prints its rate GST-inclusive, so it also matches at invoiced × (1 + GST).
export interface PriceCheckFlag {
  clientGstin: string; clientName: string; poNumber: string; clientSku: string
  productLabel?: string; packSizeGrams?: number   // display only
  units: number              // dispatched units on the flagged lines
  invoicePrice: number       // ex-GST ₹/unit we invoiced
  grnRates: number[]         // the rate(s) the GRN printed, as printed
  grnShowsGst: boolean       // false ⇒ the GRN printed no GST %, so its rate was also tried as GST-inclusive
  grnNumbers: string[]
}
export interface PnlReport {
  month: string; compareMonth: string | null
  channels: PnlChannel[]
  // Revenue is GST-inclusive when `inclGst` (the page's default: output GST is offset against input credit, so it
  // stays in the bank) and ex-GST otherwise. Either way the whole waterfall and every % run from that figure.
  // `gst` is the GST charged on the ex-GST revenue (each dispatch line's own rate).
  inclGst: boolean
  revenue: { cells: Record<string, number>; combined: number; gst: { cells: Record<string, number>; combined: number } }
  lines: PnlLineOut[]
  savedOverrides: Record<string, Record<string, number>>
  // What the bank paid staff this month, by person — the source of the three staff lines.
  staffPay: StaffPay
  // Bank payments tagged Reimbursement this month; noClaim = no claim found, so counted under Others.
  reimbursements: { total: number; noClaim: { date: string; payee: string; amount: number }[] }
  // Data-gap disclosure — mirrors mis.ts. costGapFlags: lines EXCLUDED from the waterfall (revenue AND
  // cost) because price/raw-cost is missing and booking ₹0 would distort margin. costWarnings: lines
  // still counted, but with a zero-packing-cost gap worth fixing. Absent when there are none.
  costGapFlags?: CostGapFlag[]
  costWarnings?: CostWarning[]
  // Expenses whose category no longer exists in config → dropped from the P&L by accident. Absent when none.
  unmappedExpenses?: UnmappedExpense[]
  // Bank spend the team never logged as an Expense, folded into the cost lines. Always present.
  unlogged: UnloggedBlock
  // Dispatches this month held out of revenue AND cost because they have no GRN of their own yet (GRN-basis revenue).
  awaitingGrn: { lines: number; value: number }
  // GRN-backed lines where the GRN's price differs from ours. Absent when there are none.
  priceChecks?: PriceCheckFlag[]
}

const prevMonth = (month: string): string => {
  const [y, m] = month.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

// The raw per-line, per-channel base figures (before overrides / subtotals) — used both for the
// live report and, recursively, for the comparison month's percentages.
interface PnlBase {
  channels: PnlChannel[]
  revByChannel: Map<string, number>
  gstByChannel: Map<string, number>
  totalRevenue: number
  // lineKey -> channelKey -> ₹ base (direct + allocated), for the 20 non-subtotal lines
  base: Map<string, Map<string, number>>
  staffPay: StaffPay
  // Bank payments tagged Reimbursement this month; noClaim = no claim found, so counted under Others.
  reimbursements: { total: number; noClaim: { date: string; payee: string; amount: number }[] }
  costGapFlags: CostGapFlag[]
  costWarnings: CostWarning[]
  unmappedExpenses: UnmappedExpense[]
  unlogged: UnloggedBlock
  awaitingGrn: { lines: number; value: number }
  priceChecks: PriceCheckFlag[]
}

// By-product sales come from the bank: money in, tagged with one of these income categories (choker = the
// mill's bran, our by-product). Cash basis — the month the money landed (Tahsin 2026-11-03).
const BYPRODUCT_INCOME_KEYS = ['choker_sale']

// A flag's product name, for display only. A "name" that is just the SKU code says nothing, so it is left off.
function displayName(l: any, map: any): { productLabel?: string; packSizeGrams?: number } {
  const label = [l.productLabel, map?.productLabel].find(n => n && n !== l.clientSku)
  const grams = Number(l.packSizeGrams || map?.packSizeGrams) || 0
  return { ...(label ? { productLabel: String(label) } : {}), ...(grams ? { packSizeGrams: grams } : {}) }
}

async function computeBase(orgId: string, month: string): Promise<PnlBase> {
  const { start, end } = istMonthRange(month)

  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED }, dispatchedAt: { $gte: start, $lt: end } })
    .select('clientGstin clientName poNumbers dispatchedAt lines').lean() as any[]   // _id comes too — GRN docs attach by challan id
  const skuMaps = await ClientSkuMapping.find({ orgId, status: 'confirmed' })
    .select('clientGstin clientSku nlc grainVariety productionMode productLabel packSizeGrams').lean() as any[]
  const nlcBySku = new Map(skuMaps.map(s => [`${s.clientGstin}::${s.clientSku}`, s]))
  // Mappings still awaiting confirmation: a line they would have costed is flagged 'unconfirmed_mapping', not 'uncosted'.
  const pendingSku = new Set((await ClientSkuMapping.find({ orgId, status: { $ne: 'confirmed' } }).select('clientGstin clientSku').lean() as any[])
    .map(s => `${s.clientGstin}::${s.clientSku}`))
  // Every shipment, in any month, of the POs this month touched — needed to tell which of them the GRNs on file cover.
  const poKeys = new Set<string>()
  for (const c of challans) for (const p of c.poNumbers ?? []) poKeys.add(String(p))
  const poShipments = poKeys.size
    ? await Challan.find({ orgId, status: { $in: DISPATCHED }, poNumbers: { $in: [...poKeys] } })
      .select('clientGstin poNumbers externalInvoiceNo invoiceNo lines.clientSku lines.jobId lines.dispatchedUnits').sort({ dispatchedAt: 1 }).lean() as any[]
    : []
  const jobIds = new Set<string>()
  for (const c of [...challans, ...poShipments]) c.lines?.forEach((l: any) => l.jobId && jobIds.add(String(l.jobId)))
  const jobs = await ProductionJob.find({ orgId, _id: { $in: [...jobIds].map(id => new mongoose.Types.ObjectId(id)) } })
    .select('grainVariety poNumber').lean() as any[]
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  // ── GRN basis (Tahsin 2026-11-03) ─────────────────────────────────────────────────────────────
  // Revenue is booked only once the client's GRN confirms it: accepted units × the price we invoiced, in
  // the month the goods were dispatched/invoiced. A dispatch with no GRN of its own yet is held out of the
  // month entirely — revenue AND its cost, so margin stays matched — and listed as awaiting GRN; it lands
  // when the GRN arrives. Closing a PO by hand therefore books nothing. Cost stays on the full dispatched
  // units of a GRN-backed line: units the client rejected were still made and shipped.
  // Per SHIPMENT, not per PO (2026-12-31): FirstClub takes one PO in many deliveries with a GRN each, so a PO's
  // first GRN must not release the shipments still waiting for theirs — that booked their cost with no revenue.
  // Acceptance per (client, PO, SKU) = received ÷ dispatched on the shipments the GRNs cover, capped at 1.
  // A GRN on file with no reconciliation yet (e.g. filed on B2B Billing only) counts as accepted in full.
  // The PO(s) a challan line belongs to: the challan's only PO, else its job's PO, else all of them.
  const linePosOf = (c: any, l: any): string[] => {
    const pos: string[] = (c.poNumbers ?? []).map(String)
    const jobPo = jobById.get(String(l.jobId))?.poNumber
    return pos.length === 1 ? pos : jobPo && pos.includes(String(jobPo)) ? [String(jobPo)] : pos
  }
  const grnByPo = new Map<string, Map<string, number> | null>()   // `${gstin}::${po}` → sku → factor (null = no reconciliation)
  // `${gstin}::${po}::${challanId}` of shipments still waiting for their own GRN.
  const awaitingShipments = new Set<string>()
  if (poKeys.size) {
    const recs = await GrnReceipt.find({ orgId, poNumber: { $in: [...poKeys] }, 'grns.0': { $exists: true } })
      .select('poNumber clientGstin reconciliation.lines grns.challanIds').lean() as any[]
    const docs = await GrnDocument.find({ orgId, poNumber: { $in: [...poKeys] }, removedAt: null })
      .select('poNumber clientGstin challanIds lines.invoiceKey').lean() as any[]
    const shipmentsByPo = new Map<string, any[]>()
    for (const c of poShipments) for (const p of c.poNumbers ?? []) {
      const k = `${c.clientGstin}::${p}`
      shipmentsByPo.set(k, [...(shipmentsByPo.get(k) ?? []), c])
    }
    // The PO's shipments a billing GRN document covers: attached by a person, or by the invoice number it prints.
    const coveredByDoc = (d: any): string[] => {
      const ids = new Set((d.challanIds ?? []).map(String)), keys = new Set((d.lines ?? []).map((l: any) => l.invoiceKey).filter(Boolean))
      return (shipmentsByPo.get(`${d.clientGstin}::${d.poNumber}`) ?? [])
        .filter(c => ids.has(String(c._id)) || [c.externalInvoiceNo, c.invoiceNo].some(no => [...invoiceNoKeys(no)].some(n => keys.has(n))))
        .map(c => String(c._id))
    }
    const unitsFor = (c: any, po: string) => {
      const m = new Map<string, number>()
      for (const l of c.lines ?? []) if (linePosOf(c, l).includes(po)) m.set(String(l.clientSku), (m.get(String(l.clientSku)) ?? 0) + (Number(l.dispatchedUnits) || 0))
      return m
    }
    // Which shipments wait: those no GRN on the PO covers. A GRN tied to no shipment might be anyone's, so a PO
    // carrying one holds nothing back. When a PO has receipts they decide that; billing documents can only add cover.
    const receipts = new Map(recs.map(g => [`${g.clientGstin}::${g.poNumber}`, g]))
    const docsByPo = new Map<string, any[]>()
    for (const d of docs) { const k = `${d.clientGstin}::${d.poNumber}`; docsByPo.set(k, [...(docsByPo.get(k) ?? []), d]) }
    for (const k of new Set([...receipts.keys(), ...docsByPo.keys()])) {
      const fromDocs = (docsByPo.get(k) ?? []).map(coveredByDoc)
      const fromReceipt = receipts.get(k)?.grns.map((g: any) => (g.challanIds ?? []).map(String)) as string[][] | undefined
      if ((fromReceipt ?? fromDocs).some(ids => !ids.length)) continue
      const covered = new Set([...(fromReceipt ?? []), ...fromDocs].flat())
      // The link can be incomplete (one GRN for several shipments, pinned to one of them; common before October). Units
      // received beyond what the covered shipments carried arrived on the others: oldest first, those aren't waiting.
      const spare = new Map<string, number>()
      for (const rl of receipts.get(k)?.reconciliation?.lines ?? []) spare.set(String(rl.clientSku), Number(rl.receivedUnits) || 0)
      const take = (units: Map<string, number>) => units.forEach((u, sku) => spare.set(sku, (spare.get(sku) ?? 0) - u))
      const po = k.slice(k.indexOf('::') + 2), shipments = shipmentsByPo.get(k) ?? []
      for (const c of shipments) if (covered.has(String(c._id))) take(unitsFor(c, po))
      for (const c of shipments) {
        if (covered.has(String(c._id))) continue
        const units = unitsFor(c, po)
        if ([...units.keys()].some(sku => (spare.get(sku) ?? 0) > 0)) take(units)
        else awaitingShipments.add(`${k}::${c._id}`)
      }
    }
    // Units on waiting shipments come out of the reconciliation's dispatched total, or they'd read as a shortfall
    // on the shipments that did get their GRN.
    const waitingUnits = new Map<string, number>()   // `${gstin}::${po}::${sku}`
    for (const c of poShipments) for (const l of c.lines ?? []) for (const po of linePosOf(c, l))
      if (awaitingShipments.has(`${c.clientGstin}::${po}::${c._id}`)) {
        const k = `${c.clientGstin}::${po}::${l.clientSku}`
        waitingUnits.set(k, (waitingUnits.get(k) ?? 0) + (Number(l.dispatchedUnits) || 0))
      }
    for (const g of recs) {
      const lines = g.reconciliation?.lines as any[] | undefined
      if (!lines?.length) { grnByPo.set(`${g.clientGstin}::${g.poNumber}`, null); continue }
      const bySku = new Map<string, number>()
      for (const rl of lines) {
        const d = (Number(rl.dispatchedUnits) || 0) - (waitingUnits.get(`${g.clientGstin}::${g.poNumber}::${rl.clientSku}`) ?? 0), r = Number(rl.receivedUnits) || 0
        bySku.set(String(rl.clientSku), d > 0 ? Math.min(1, Math.max(0, r / d)) : 1)
      }
      grnByPo.set(`${g.clientGstin}::${g.poNumber}`, bySku)
    }
    for (const d of docs) { const k = `${d.clientGstin}::${d.poNumber}`; if (!grnByPo.has(k)) grnByPo.set(k, null) }
  }
  // The GRN's own printed rates, for the price cross-check. A GRN document is tied to a dispatch by its PO (matched
  // at filing, or as printed) or by a person attaching it to the challan on B2B Billing. Only rates the GRN itself
  // printed and that add up to its printed line total are trusted — a rate filled in from the PO, or a line whose
  // figures disagree (a parser misread), says nothing about drift.
  const challanIds = challans.map(c => c._id)
  const grnRates = new Map<string, { rate: number; showsGst: boolean; grnNumber: string }[]>()   // `${gstin}::${po}::${sku}` or `ch:${challanId}::${sku}`
  if (challans.length) {
    const rateDocs = await GrnDocument.find({
      orgId, removedAt: null,
      $or: [
        ...(poKeys.size ? [{ poNumber: { $in: [...poKeys] } }, { parsedPoNumber: { $in: [...poKeys] } }] : []),
        { challanIds: { $in: challanIds } },
      ],
    }).select('clientGstin poNumber parsedPoNumber challanIds grnNumber lines').lean() as any[]
    const add = (k: string, v: { rate: number; showsGst: boolean; grnNumber: string }) => grnRates.set(k, [...(grnRates.get(k) ?? []), v])
    for (const d of rateDocs) {
      const pos = new Set([d.poNumber, d.parsedPoNumber].filter(Boolean).map(String))
      for (const l of d.lines ?? []) {
        if (l.priceSource !== 'grn' || l.amountMismatch || !(Number(l.unitRate) > 0) || !(Number(l.qty) > 0)) continue
        const v = { rate: Number(l.unitRate), showsGst: l.gstRate != null, grnNumber: d.grnNumber ?? '' }
        for (const po of pos) add(`${d.clientGstin}::${po}::${l.clientSku}`, v)
        for (const cid of d.challanIds ?? []) add(`ch:${cid}::${l.clientSku}`, v)
      }
    }
  }
  const priceCheckByKey = new Map<string, PriceCheckFlag>()
  // Equal to the paisa; or, for a GRN that prints no GST %, our price plus GST (it prints GST-inclusive).
  const ratesAgree = (grn: { rate: number; showsGst: boolean }, price: number, gstRate: number) =>
    Math.abs(grn.rate - price) <= 0.01 || (!grn.showsGst && Math.abs(grn.rate - price * (1 + gstRate / 100)) <= 0.05)
  // The share of a challan line the client's GRN accepted; null = this shipment has no GRN yet.
  const acceptedShare = (c: any, l: any): number | null => {
    const linePos = linePosOf(c, l)
    let share: number | null = null
    for (const po of linePos) {
      const k = `${c.clientGstin}::${po}`
      if (!grnByPo.has(k) || awaitingShipments.has(`${k}::${c._id}`)) continue
      const bySku = grnByPo.get(k)
      const f = bySku ? (bySku.get(String(l.clientSku)) ?? 1) : 1
      share = share === null ? f : Math.max(share, f)
    }
    return share
  }
  const awaitingGrn = { lines: 0, value: 0 }

  const cfgCache = new Map<string, any>(), costCache = new Map<string, { cost: number; found: boolean }>()
  const bomCache = new Map<string, number>(), rmCache = new Map<string, any>()

  // Per-channel revenue + directly-attributed computed raw/packing. Untagged (no clientGstin)
  // production contributes its raw/packing to the allocation pool, not a column.
  const channelNames = new Map<string, string>()
  const revByChannel = new Map<string, number>()
  const gstByChannel = new Map<string, number>()   // GST charged on revenueByChannel, at each line's own rate
  const directRaw = new Map<string, number>()      // channelKey -> ₹
  const directPacking = new Map<string, number>()
  let poolRaw = 0, poolPacking = 0
  // Data-gap disclosure, same taxonomy as mis.ts (see PnlReport). Excluding lines rather than booking
  // ₹0 keeps GP honest — the previous behaviour silently absorbed missing raw/price as free COGS.
  const costGapByKey = new Map<string, CostGapFlag>()
  const costWarnByKey = new Map<string, CostWarning>()

  for (const c of challans) {
    const gstin: string = c.clientGstin || ''
    if (gstin && !channelNames.has(gstin)) channelNames.set(gstin, c.clientName || gstin)
    for (const l of c.lines || []) {
      const map = nlcBySku.get(`${gstin}::${l.clientSku}`)
      // What we actually invoiced, full stop. No fallback to the SKU master: the challan line is a
      // snapshot of the real transaction, the master is a reference default that drifts. Preferring the
      // master meant revenue was reported at a price nobody was ever charged. A line with no price is a
      // gap to disclose (below), never a number to substitute.
      const price = Number(l.unitSellPrice) || 0
      const units = l.dispatchedUnits || 0
      // GRN basis: a client line whose shipment has no GRN is held out of this month (revenue and cost).
      const accepted = gstin ? acceptedShare(c, l) : 1
      if (accepted === null) {
        if (units > 0) { awaitingGrn.lines += 1; awaitingGrn.value = Math.round((awaitingGrn.value + units * price) * 100) / 100 }
        continue
      }
      const job = jobById.get(String(l.jobId))
      const variety = job?.grainVariety ?? map?.grainVariety
      const cfg = await getConfigByVariety(orgId, variety, cfgCache)
      // Dispatch-only (outsourced) SKUs arrive packed: costed per unit from their white-label receipt.
      const isOutsourced = map?.productionMode === 'outsourced'
      const isRepack = map?.productionMode === 'repack'
      const isAssemblyBlend = !isRepack && (cfg?.productType === 'blend' || (!!cfg?.blendRecipe?.length && !cfg?.milledRecipe?.length))
      const finishedKg = l.dispatchedWeightKg || 0
      // Priced as at the DISPATCH DAY (Tahsin 2026-12-09), never "now" and no longer month end: a price applies
      // from the day it changes, so a later purchase can't reach back to earlier dispatches — see costAsOf.
      const asOf = costAsOf(c.dispatchedAt, end)
      const rawResult = isOutsourced
        ? await outsourcedCostForUnits(orgId, l.clientSku, units, costCache, asOf)
        : isRepack
        ? await repackCostForKg(orgId, cfg, costCache, finishedKg, asOf)
        : isAssemblyBlend
          ? await blendCostForKg(orgId, cfg, cfgCache, costCache, rmCache, finishedKg, asOf)
          : await rawCostForKg(orgId, job, cfg, cfgCache, costCache, rmCache, finishedKg, asOf)
      const packPerUnit = await packingCostPerUnit(orgId, l.clientSku, bomCache, asOf, c.dispatchedAt)   // priced on the dispatch day, like raw; the list in force that day

      // Exclude + flag lines that would silently distort margin (see mis.ts for the identical rule):
      //  unpriced      — TAGGED line shipped units at ₹0 price (revenue understated). Untagged/internal
      //                  production legitimately carries no price, so it is NEVER an 'unpriced' gap.
      //  uncosted      — weight shipped but NO raw cost master found (COGS would silently book ₹0).
      //  zero_raw_cost — a cost master was found but priced ₹0 (a shipped good is never truly ₹0 raw).
      const unpriced = !!gstin && units > 0 && price === 0
      const costed = isOutsourced ? units > 0 : finishedKg > 0   // outsourced cost is per unit, weight-free
      const uncosted = costed && !rawResult.found
      const zeroRaw = costed && rawResult.found && rawResult.cost === 0
      if (unpriced || uncosted || zeroRaw) {
        const reason: CostGapFlag['reason'] = unpriced ? 'unpriced'
          : uncosted ? (!map && pendingSku.has(`${gstin}::${l.clientSku}`) ? 'unconfirmed_mapping' : 'uncosted') : 'zero_raw_cost'
        const key = `${gstin || '__untagged__'}::${l.clientSku}`
        const existing = costGapByKey.get(key)
        if (existing) { existing.units += units; existing.netRevenue += units * price }
        else costGapByKey.set(key, { channel: gstin || '__untagged__', clientName: c.clientName || gstin || '__untagged__', sku: l.clientSku, ...displayName(l, map), units, netRevenue: units * price, reason })
        continue
      }

      if (gstin) {
        const lineRev = units * price * accepted
        const gstRate = Number(l.gstRate) || 0
        revByChannel.set(gstin, (revByChannel.get(gstin) ?? 0) + lineRev)
        gstByChannel.set(gstin, (gstByChannel.get(gstin) ?? 0) + lineRev * gstRate / 100)
        // GRN price cross-check — flags only, never changes the figure.
        const linePos = linePosOf(c, l)
        const seen = [...linePos.flatMap(po => grnRates.get(`${gstin}::${po}::${l.clientSku}`) ?? []), ...(grnRates.get(`ch:${c._id}::${l.clientSku}`) ?? [])]
        const off = seen.filter(g => !ratesAgree(g, price, gstRate))
        if (off.length) {
          const po = linePos.join(', ')
          const key = `${gstin}::${po}::${l.clientSku}::${price}`
          const f: PriceCheckFlag = priceCheckByKey.get(key) ?? { clientGstin: gstin, clientName: c.clientName || gstin, poNumber: po, clientSku: l.clientSku, ...displayName(l, map), units: 0, invoicePrice: price, grnRates: [], grnShowsGst: true, grnNumbers: [] }
          f.units += units
          for (const g of off) {
            if (!f.grnRates.includes(g.rate)) f.grnRates.push(g.rate)
            if (g.grnNumber && !f.grnNumbers.includes(g.grnNumber)) f.grnNumbers.push(g.grnNumber)
            if (!g.showsGst) f.grnShowsGst = false
          }
          priceCheckByKey.set(key, f)
        }
        directRaw.set(gstin, (directRaw.get(gstin) ?? 0) + rawResult.cost)
        directPacking.set(gstin, (directPacking.get(gstin) ?? 0) + packPerUnit * units)
      } else {
        // internal / untagged production: no revenue booked, costs go to the allocation pool
        poolRaw += rawResult.cost
        poolPacking += packPerUnit * units
      }
      // Non-excluding: zero packing cost (missing BOM / unpriced packing materials) — the line still
      // counts (packing is small vs raw), this just flags the gap so someone wires up the SKU's BOM.
      if (units > 0 && packPerUnit === 0 && !isOutsourced) {   // arrives packed — no BOM expected
        const key = `${gstin || '__untagged__'}::${l.clientSku}`
        const existing = costWarnByKey.get(key)
        if (existing) existing.units += units
        else costWarnByKey.set(key, { channel: gstin || '__untagged__', clientName: c.clientName || gstin || '__untagged__', sku: l.clientSku, ...displayName(l, map), units, reason: 'zero_packing' })
      }
    }
  }

  // ── GRN adjustment: none any more ─────────────────────────────────────────────────────────────
  // Revenue above is already what the GRN accepted, so the AR rows that used to adjust it here (kind
  // 'grn_credit' — the dispatched-vs-received gap — and 'credit_note', issued against the client's debit
  // note for that same shortfall) would count the shortfall a second time. They stay in Receivables;
  // they no longer touch the MIS.

  const channels: PnlChannel[] = [...channelNames.entries()].map(([key, name]) => ({ key, name }))
  // DTC (our own storefront) never passes through MFlow dispatch, so its revenue, raw material and packaging are typed
  // in per month. Revenue is entered as it reaches the bank — GST-inclusive — and split back at the flour rate, so the
  // ex-GST view and the revenue-share allocation below run on the same footing as every B2B channel. Its raw and
  // packaging are saved overrides on its own cells (see computePnlReport); it takes NO share of the computed raw /
  // packing pool (untagged production), but does carry its revenue share of every overhead.
  const dtcInclGst = Number((await getOverrides(orgId, month))[REVENUE_KEY]?.[DTC_KEY]) || 0
  channels.push({ key: DTC_KEY, name: 'DTC' })
  revByChannel.set(DTC_KEY, dtcInclGst / (1 + DTC_GST_RATE))
  gstByChannel.set(DTC_KEY, dtcInclGst - dtcInclGst / (1 + DTC_GST_RATE))
  const totalRevenue = [...revByChannel.values()].reduce((s, v) => s + v, 0)

  // Company-wide expense pools, keyed by misLine. Expenses AND reimbursements share ONE category
  // taxonomy (a category's usableFor may include both) — so a line's categoryKey → misLine lookup is
  // the SAME explicit, user-defined map for either source. No AI/heuristic matching: it's a plain dict.
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
  const misLineByKey = new Map<string, string>((org?.settings?.expenseCategories || []).map((c: any) => [c.key, c.misLine || 'excluded']))
  const catLabelByKey = new Map<string, string>((org?.settings?.expenseCategories || []).map((c: any) => [c.key, c.label || c.key]))
  const expensePool = new Map<string, number>()
  // Per-CATEGORY logged total, for the unlogged-expense reconciliation below. Kept separately from
  // expensePool (which is keyed by misLine) because several categories share one P&L line — netting
  // against the bank has to happen at the category the statement was tagged with, not the line.
  const loggedByCategory = new Map<string, number>()
  // Hardening: a line whose categoryKey isn't in the config at all (renamed/deleted category —
  // categoryKey is snapshotted at log time) would silently resolve to 'excluded' and drop out of the
  // P&L. Collect those separately and disclose them, so accidental drops can't hide as intentional
  // exclusions. `has()` distinguishes "not configured" (accident) from "configured, misLine excluded"
  // (deliberate, e.g. raw_materials/capex whose cost is computed elsewhere).
  const unmappedByKey = new Map<string, UnmappedExpense>()
  const flagUnmapped = (l: any, reason: UnmappedExpense['reason']) => {
    const u = unmappedByKey.get(l.categoryKey)
      ?? { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel || l.categoryKey, amount: 0, count: 0, reason }
    u.amount += l.amount || 0; u.count++
    unmappedByKey.set(l.categoryKey, u)
  }
  const accrue = (lines: any[]) => {
    for (const l of lines || []) {
      if (!(l.expenseDate >= start && l.expenseDate < end)) continue
      if (STAFF_PAY_KEYS.includes(l.categoryKey)) continue   // staff cost comes from the bank only (staffPay.ts)
      if (!misLineByKey.has(l.categoryKey)) { flagUnmapped(l, 'unknown_category'); continue }
      const line = misLineByKey.get(l.categoryKey)!
      if (line === 'excluded') continue          // deliberate: not in P&L (costed elsewhere)
      if (!line) { flagUnmapped(l, 'unmapped_misline'); continue }  // category exists but misLine never chosen
      expensePool.set(line, (expensePool.get(line) ?? 0) + (l.amount || 0))
      loggedByCategory.set(l.categoryKey, (loggedByCategory.get(l.categoryKey) ?? 0) + (l.amount || 0))
    }
  }
  const expenses = await Expense.find({ orgId, status: { $in: ['verified', 'logged'] } }).select('lines').lean() as any[]
  for (const e of expenses) accrue(e.lines)
  // Money paid back to staff: counted from the bank payment, in the month paid, never from the claim (reimbursementPay.ts).
  // A matching claim says which line it belongs to; claim lines in an excluded category (raw materials, costed on
  // dispatch) stay out. No claim, or a category with no line → Others, and listed on the page.
  const reimbPaid = await reimbursementsForMonth(orgId, month)
  for (const r of reimbPaid)
    for (const x of r.parts.length ? r.parts : [{ categoryKey: '', amount: r.amount }]) {
      const line = misLineByKey.get(x.categoryKey) || UNTAGGED_LINE
      if (line !== 'excluded') expensePool.set(line, (expensePool.get(line) ?? 0) + x.amount)
    }
  const reimbursements = {
    total: Math.round(reimbPaid.reduce((t, r) => t + r.amount, 0) * 100) / 100,
    noClaim: reimbPaid.filter(r => !r.parts.length).map(r => ({ date: r.date.toISOString().slice(0, 10), payee: r.payee, amount: r.amount })),
  }

  // ── Unlogged bank spend ───────────────────────────────────────────────────────────────────────
  // The team pays porters, couriers and small suppliers by UPI from the business account but does
  // not always log an Expense — so the P&L understates cost by whatever they missed. The committed
  // bank statement is the ground truth for cash that actually left, and its debit lines carry the
  // SAME categoryKey chart as Expense lines, so the two are directly comparable.
  //
  // The comparison is deliberately done at CATEGORY TOTAL level, never per transaction. Per-payment
  // matching (amount + date window) empirically pairs only ~57% of debits — the team rounds amounts,
  // rent is paid net of TDS while logged gross, some bills are paid in cash — and every unpaired
  // debit would then be added on top of an expense that is already in the pool. Netting totals makes
  // that class of double-count impossible: if the logged total already covers the bank total, the
  // adjustment is zero regardless of whether any individual rows line up.
  //
  //   adjustment = bankTotal − loggedTotal   per category, per month (signed)
  //
  // Only categories whose misLine is set and NOT 'excluded' participate, which is precisely "this
  // rupee would have moved the P&L". That automatically skips raw materials and packing (costed from
  // GrainLot/MaterialBom on dispatch), wages/salary/overtime (counted in full by staffPay), capex, loan repayments
  // and inter-account transfers — all of which appear as large bank debits and none of which belong
  // in an expense pool. No separate watch-list to maintain: remap a category and this follows.
  //
  // SIGNED per category, not clamped: a category logged ABOVE its bank total contributes a NEGATIVE
  // adjustment. The rule is that the statement is authoritative wherever it has data, so after the
  // adjustment each in-scope category resolves to its BANK total if the statement covers it, and to
  // its LOGGED total if it does not:
  //
  //   pool = Σ bank_c  (categories the statement covers)  +  Σ logged_c  (categories it does not)
  //
  // which is why a pool can never be driven negative by this. The cost of the rule is that a real
  // payment made in cash, or from an account whose statement was not uploaded, reads as an
  // over-log and pulls its line DOWN — so every account the business pays from should be uploaded
  // for the month before the adjustment is applied.
  //
  // Reimbursement payouts are tagged 'Reimbursement' (misLine excluded), so they never reach a category here; they are
  // counted in full above, whether or not this adjustment is applied.
  const stmts = await BankStatement.find({ orgId, month, status: 'committed' })
    .select('accountLabel lines').lean() as any[]
  const bankByCategory = new Map<string, number>()
  // Money out with no tag is counted too, under Others (Tahsin 2026-11-04) — before, it reached no line at all, so a
  // month with untagged spend understated cost and said nothing. It is its own row ('Untagged bank spend') in the
  // reconciliation, so it shows; tagging a row on the bank statement moves it to its real line.
  for (const st of stmts)
    for (const l of st.lines || []) {
      if (l.direction !== 'out') continue
      if (STAFF_PAY_KEYS.includes(l.categoryKey)) continue   // already counted in full by staffPay
      const key = l.categoryKey || UNTAGGED_KEY
      const line = l.categoryKey ? misLineByKey.get(l.categoryKey) : UNTAGGED_LINE
      if (!line || line === 'excluded') continue
      bankByCategory.set(key, (bankByCategory.get(key) ?? 0) + (l.amount || 0))
    }
  // The shortfall is ALWAYS computed (so the report can show what is available to pull in, and say
  // so when no statement has been committed) but only enters expensePool once the month is opted in.
  const unloggedApplied = await getUnloggedApplied(orgId, month)
  const unloggedRows: UnloggedExpense[] = []
  for (const [key, bankTotal] of bankByCategory) {
    const loggedTotal = loggedByCategory.get(key) ?? 0
    const adjustment = bankTotal - loggedTotal
    if (adjustment === 0) continue
    const line = key === UNTAGGED_KEY ? UNTAGGED_LINE : misLineByKey.get(key)!
    if (unloggedApplied) expensePool.set(line, (expensePool.get(line) ?? 0) + adjustment)
    unloggedRows.push({ categoryKey: key, categoryLabel: key === UNTAGGED_KEY ? 'Untagged bank spend' : catLabelByKey.get(key) ?? key, misLine: line, bankTotal, loggedTotal, adjustment })
  }
  unloggedRows.sort((a, b) => b.adjustment - a.adjustment)
  const unlogged: UnloggedBlock = {
    statementsFound: stmts.length,
    accounts: stmts.map(s => s.accountLabel),
    applied: unloggedApplied,
    total: unloggedRows.reduce((s, r) => s + r.adjustment, 0),
    rows: unloggedRows,
  }

  // Staff cost: what the bank paid in the month, never payroll.
  const staffPay = await staffPayForMonth(orgId, month)

  // Allocation weights by revenue (equal split if revenue is zero).
  const b2b = channels.filter(c => c.key !== DTC_KEY)
  const shareOf = (ch: string): number =>
    totalRevenue > 0 ? (revByChannel.get(ch) ?? 0) / totalRevenue : (ch !== DTC_KEY && b2b.length ? 1 / b2b.length : 0)
  // The computed raw / packing pool is production that went out through MFlow untagged: it belongs to the B2B
  // channels only, split by their revenue. DTC's raw and packaging are typed in.
  const b2bRevenue = totalRevenue - (revByChannel.get(DTC_KEY) ?? 0)
  const b2bShareOf = (ch: string): number => ch === DTC_KEY ? 0
    : b2bRevenue > 0 ? (revByChannel.get(ch) ?? 0) / b2bRevenue : (b2b.length ? 1 / b2b.length : 0)

  // By-product (choker) sales: bank money-in tagged as a by-product sale, in this month's committed statements.
  const byStmts = await BankStatement.find({ orgId, month, status: 'committed' }).select('lines.direction lines.categoryKey lines.amount').lean() as any[]
  let byproductPool = 0
  for (const st of byStmts) for (const l of st.lines ?? [])
    if (l.direction === 'in' && BYPRODUCT_INCOME_KEYS.includes(String(l.categoryKey))) byproductPool += Number(l.amount) || 0

  // Per-line allocated company-wide pool.
  const allocatedPool = (key: string): number => {
    const def = PNL_LINES.find(l => l.key === key)!
    if (def.source.kind === 'computed') return def.source.part === 'raw' ? poolRaw : poolPacking
    if (def.source.kind === 'staff') return staffPay.pools[def.source.bucket]
    if (def.source.kind === 'manual') return 0
    if (def.source.kind === 'byproduct') return byproductPool
    // expense-fed (management_salary is handled specially in the base loop, never here)
    return expensePool.get(key) ?? 0
  }

  const base = new Map<string, Map<string, number>>()
  for (const def of PNL_LINES) {
    const cells = new Map<string, number>()
    const direct = def.source.kind === 'computed'
      ? (def.source.part === 'raw' ? directRaw : directPacking)
      : null
    // management_salary draws the management staff pay AND any expense category mapped to it.
    const pool = def.key === 'management_salary'
      ? (staffPay.pools.management + (expensePool.get('management_salary') ?? 0))
      : allocatedPool(def.key)
    for (const ch of channels) {
      const d = direct?.get(ch.key) ?? 0
      cells.set(ch.key, r0(d + pool * (def.source.kind === 'computed' ? b2bShareOf(ch.key) : shareOf(ch.key))))
    }
    base.set(def.key, cells)
  }

  return { channels, revByChannel, gstByChannel, totalRevenue, base, staffPay, reimbursements, costGapFlags: [...costGapByKey.values()], costWarnings: [...costWarnByKey.values()], unmappedExpenses: [...unmappedByKey.values()], unlogged, awaitingGrn, priceChecks: [...priceCheckByKey.values()] }
}

// Lines that used to be typed in by hand and are now computed: a figure saved for them before is ignored.
const COMPUTED_NOW = new Set(['by_product_sales'])

// Combined-level % of revenue for every line + subtotal of a base (used for bps comparison).
function combinedPercents(pb: PnlBase, overrides: Record<string, Record<string, number>>): Map<string, number> {
  const cellVal = (line: string, ch: string): number => (COMPUTED_NOW.has(line) ? undefined : overrides[line]?.[ch]) ?? pb.base.get(line)?.get(ch) ?? 0
  const combinedOf = (line: string) => pb.channels.reduce((s, c) => s + cellVal(line, c.key), 0)
  // Net cost of a tier: credit lines (By-product Sales) count negative — they reduce cost / add margin.
  const tierCost = (tier: PnlTier) => PNL_LINES.filter(l => l.tier === tier)
    .reduce((s, l) => s + (l.credit ? -combinedOf(l.key) : combinedOf(l.key)), 0)
  const rev = pb.totalRevenue
  const cm1 = rev - tierCost('cm1')
  const cm2 = cm1 - tierCost('cm2')
  const ebitda = cm2 - tierCost('overhead')
  const pct = new Map<string, number>()
  for (const l of PNL_LINES) pct.set(l.key, rev > 0 ? combinedOf(l.key) / rev * 100 : 0)
  pct.set('cm1', rev > 0 ? cm1 / rev * 100 : 0)
  pct.set('cm2', rev > 0 ? cm2 / rev * 100 : 0)
  pct.set('ebitda', rev > 0 ? ebitda / rev * 100 : 0)
  return pct
}

// Revenue with the GST charged on it added in, per channel — the "money that reaches the bank" view. Mutates `pb`.
function addGstToRevenue(pb: PnlBase): void {
  let total = 0
  for (const [ch, g] of pb.gstByChannel) { pb.revByChannel.set(ch, (pb.revByChannel.get(ch) ?? 0) + g); total += g }
  pb.totalRevenue += total
}

export async function computePnlReport(orgId: string, month: string, compareMonth?: string | null, _now: Date = new Date(), opts: { inclGst?: boolean } = {}): Promise<PnlReport> {
  const compare = compareMonth === undefined ? prevMonth(month) : compareMonth
  const inclGst = !!opts.inclGst
  const [pb, overrides] = await Promise.all([computeBase(orgId, month), getOverrides(orgId, month)])
  // GST on the ex-GST revenue, read before it is folded in, so the report can still say how much of revenue it is.
  const gstCells: Record<string, number> = {}
  for (const ch of pb.channels) gstCells[ch.key] = r0(pb.gstByChannel.get(ch.key) ?? 0)
  if (inclGst) addGstToRevenue(pb)

  // comparison percentages (null when no compare month) — its own base + its own saved overrides
  let comparePct: Map<string, number> | null = null
  if (compare) {
    const [cbase, coverrides] = await Promise.all([computeBase(orgId, compare), getOverrides(orgId, compare)])
    if (inclGst) addGstToRevenue(cbase)   // same basis both months, or every bps would carry the GST rate
    comparePct = combinedPercents(cbase, coverrides)
  }

  const cellVal = (line: string, ch: string): number => (COMPUTED_NOW.has(line) ? undefined : overrides[line]?.[ch]) ?? pb.base.get(line)?.get(ch) ?? 0
  const rev = pb.totalRevenue
  const bps = (pct: number, key: string) => comparePct ? r0((pct - (comparePct.get(key) ?? 0)) * 100) : 0

  // Ordered output: tier lines then that tier's subtotal.
  const lines: PnlLineOut[] = []
  const emitTier = (tier: PnlTier) => {
    for (const def of PNL_LINES.filter(l => l.tier === tier)) {
      const cells: Record<string, number> = {}
      for (const ch of pb.channels) cells[ch.key] = cellVal(def.key, ch.key)
      const combined = pb.channels.reduce((s, c) => s + cells[c.key], 0)
      const pct = rev > 0 ? combined / rev * 100 : 0
      lines.push({ key: def.key, label: def.label, tier, kind: 'line', manual: def.manual, credit: !!def.credit, cells, combined, pct, bps: bps(pct, def.key) })
    }
  }
  // running per-channel subtotal (revenue − Σcosts so far; credit lines ADD instead of subtract)
  const running: Record<string, number> = Object.fromEntries(pb.channels.map(c => [c.key, pb.revByChannel.get(c.key) ?? 0]))
  const applyTier = (tier: PnlTier) => {
    for (const def of PNL_LINES.filter(l => l.tier === tier))
      for (const ch of pb.channels) running[ch.key] += (def.credit ? 1 : -1) * cellVal(def.key, ch.key)
  }
  const emitSubtotal = (key: string, label: string) => {
    const cells: Record<string, number> = {}
    for (const ch of pb.channels) cells[ch.key] = r0(running[ch.key])
    const combined = pb.channels.reduce((s, c) => s + cells[c.key], 0)
    const pct = rev > 0 ? combined / rev * 100 : 0
    lines.push({ key, label, tier: 'subtotal', kind: 'subtotal', manual: false, credit: false, cells, combined, pct, bps: bps(pct, key) })
  }

  emitTier('cm1'); applyTier('cm1'); emitSubtotal('cm1', 'CM1')
  emitTier('cm2'); applyTier('cm2'); emitSubtotal('cm2', 'CM2')
  emitTier('overhead'); applyTier('overhead'); emitSubtotal('ebitda', 'EBITDA')

  const revenueCells: Record<string, number> = {}
  for (const ch of pb.channels) revenueCells[ch.key] = r0(pb.revByChannel.get(ch.key) ?? 0)

  return {
    month, compareMonth: compare ?? null,
    channels: pb.channels,
    inclGst,
    revenue: { cells: revenueCells, combined: r0(rev), gst: { cells: gstCells, combined: Object.values(gstCells).reduce((s, v) => s + v, 0) } },
    lines,
    savedOverrides: overrides,
    staffPay: pb.staffPay,
    reimbursements: pb.reimbursements,
    ...(pb.costGapFlags.length ? { costGapFlags: pb.costGapFlags } : {}),
    ...(pb.costWarnings.length ? { costWarnings: pb.costWarnings } : {}),
    ...(pb.unmappedExpenses.length ? { unmappedExpenses: pb.unmappedExpenses } : {}),
    unlogged: pb.unlogged,
    awaitingGrn: pb.awaitingGrn,
    ...(pb.priceChecks.length ? { priceChecks: pb.priceChecks } : {}),
  }
}
