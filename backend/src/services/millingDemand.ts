// Milling Planner engine: turn open sales orders into "how much flour of each variety to mill",
// live and netted against flour already produced. Optimizes for the mill's real constraint —
// minimizing changeovers — by proposing the FULL remaining demand per variety as one front-loaded
// campaign, bounded by a short milling horizon so we don't mill too far ahead.
//
// Split mirrors the coverage engine: a PURE aggregator (aggregateMillingDemand) that's trivially
// unit-testable, and a thin DB wiring layer (computeMillingPlan) that loads the inputs. Flour is
// keyed by VARIETY (ProductConfig.productKey), not by grain material, and we do NOT gross up by
// extraction yield — that's flour to mill, not grain to buy. Blends fan into their component
// milled flours; a blend never gets its own campaign.

import { withoutVoid } from './voidPos'
import { istDayKey } from './coverageDigest'
import { subtractWorkingDays, type WorkingDayConfig } from './scheduling'
import Organization from '../models/Organization'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import SubLot from '../models/SubLot'
import { ProductionPlan } from '../models/ProductionPlan'
import { computeStock } from './stock'

export type Urgency = 'slipping' | 'run_now' | 'on_track' | 'queue'

export interface MillOrderLine {
  poNumber: string
  clientName: string
  clientSku: string
  variety: string
  flourKg: number
  dueDate: string          // ISO yyyy-mm-dd (dispatch target)
  lastMillableDay: string  // ISO yyyy-mm-dd (dispatch − downstream milling lead, working days)
  fromBlend: boolean
}

export interface OrderDriver {
  poNumber: string
  clientName: string
  clientSku: string
  dueDate: string
  flourKg: number
  fromBlend: boolean
}

export interface VarietyCampaign {
  variety: string
  demandKg: number       // total in-horizon flour demand (before pool netting)
  poolKg: number         // standing qc-passed flour pool for this variety
  proposedKg: number     // remaining to mill = max(0, demand − pool)
  producedKg: number     // milled toward this variety today
  committedKg: number | null // manager's committed target (ProductionPlan), or null if unset
  lastMillableDay: string    // earliest across driving orders
  urgency: Urgency
  floorKg: number        // must-mill-today: demand due today, netted by pool
  norm7Kg: number        // avg daily produced over the last 7 days
  drivers: OrderDriver[]
}

export interface AtRiskOrder {
  poNumber: string
  clientName: string
  variety: string
  flourKg: number
  dueDate: string
  lastMillableDay: string
}

// Every millable variety (each milled ProductConfig), with its current stock/production/committed
// context. Lets the planner offer make-to-stock milling for varieties beyond current orders — the
// ones fully covered by stock (proposedKg 0) and the ones with no open orders at all (hasDemand
// false, absent from `campaigns`). Blends are excluded (they're assembled from milled components).
export interface MillableVariety {
  variety: string
  poolKg: number
  producedKg: number
  committedKg: number | null
  norm7Kg: number      // avg daily produced over the last 7 days (for the over-mill guardrail)
  hasDemand: boolean   // true if this variety drives at least one in-horizon campaign
}

export interface MillingDemandResult {
  day: string
  horizonDays: number
  campaigns: VarietyCampaign[]
  atRisk: AtRiskOrder[]
  millable: MillableVariety[]
  trend: { todayKg: number; yesterdayKg: number; avg7Kg: number }
}

export interface MillAggInput {
  today: string
  horizonDays: number
  lines: MillOrderLine[]                        // already horizon-filtered
  poolByVariety: Record<string, number>         // qcPassedOnHand
  producedTodayByVariety: Record<string, number>
  committedByVariety: Record<string, number>    // manager target from ProductionPlan
  norm7ByVariety: Record<string, number>
  trend: { todayKg: number; yesterdayKg: number; avg7Kg: number }
}

const URGENCY_RANK: Record<Urgency, number> = { slipping: 0, run_now: 1, on_track: 2, queue: 3 }

function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`)
  const b = Date.parse(`${toIso}T00:00:00Z`)
  return Math.round((b - a) / 86_400_000)
}

function urgencyFor(today: string, earliestLastMillable: string): Urgency {
  const diff = daysBetween(today, earliestLastMillable)
  if (diff < 0) return 'slipping'
  if (diff <= 1) return 'run_now'
  if (diff <= 3) return 'on_track'
  return 'queue'
}

// Pure: fold order lines (one per variety-contribution) into per-variety campaigns. No IO.
export function aggregateMillingDemand(input: MillAggInput): MillingDemandResult {
  const byVariety = new Map<string, MillOrderLine[]>()
  for (const l of input.lines) {
    const arr = byVariety.get(l.variety) ?? []
    arr.push(l)
    byVariety.set(l.variety, arr)
  }

  const campaigns: VarietyCampaign[] = []
  for (const [variety, lines] of byVariety) {
    const demandKg = lines.reduce((s, l) => s + l.flourKg, 0)
    const pool = input.poolByVariety[variety] ?? 0
    const proposedKg = Math.max(0, demandKg - pool)
    const earliest = lines.reduce((m, l) => (l.lastMillableDay < m ? l.lastMillableDay : m), lines[0].lastMillableDay)
    const urgency = urgencyFor(input.today, earliest)
    // must-mill-today = demand of orders whose last-millable day is today (or already past), netted
    // by the standing pool. If the pool covers today's due, the floor is zero.
    const dueTodayKg = lines.filter(l => l.lastMillableDay <= input.today).reduce((s, l) => s + l.flourKg, 0)
    const floorKg = Math.max(0, dueTodayKg - pool)

    // roll drivers up per (po, sku) so a blend split doesn't double a row
    const driverMap = new Map<string, OrderDriver>()
    for (const l of lines) {
      const key = `${l.poNumber}|${l.clientSku}`
      const d = driverMap.get(key)
      if (d) { d.flourKg += l.flourKg; d.fromBlend = d.fromBlend || l.fromBlend }
      else driverMap.set(key, { poNumber: l.poNumber, clientName: l.clientName, clientSku: l.clientSku, dueDate: l.dueDate, flourKg: l.flourKg, fromBlend: l.fromBlend })
    }
    const drivers = [...driverMap.values()].sort((a, b) => a.dueDate.localeCompare(b.dueDate))

    const committed = input.committedByVariety[variety]
    campaigns.push({
      variety, demandKg, poolKg: pool, proposedKg,
      producedKg: input.producedTodayByVariety[variety] ?? 0,
      committedKg: committed === undefined ? null : committed,
      lastMillableDay: earliest, urgency, floorKg,
      norm7Kg: input.norm7ByVariety[variety] ?? 0,
      drivers,
    })
  }

  campaigns.sort((a, b) =>
    URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] ||
    a.lastMillableDay.localeCompare(b.lastMillableDay) ||
    b.proposedKg - a.proposedKg)

  const atRisk: AtRiskOrder[] = input.lines
    .filter(l => l.lastMillableDay < input.today)
    .map(l => ({ poNumber: l.poNumber, clientName: l.clientName, variety: l.variety, flourKg: l.flourKg, dueDate: l.dueDate, lastMillableDay: l.lastMillableDay }))
    .sort((a, b) => a.lastMillableDay.localeCompare(b.lastMillableDay))

  // millable is the full variety universe (needs the config list) — filled by the DB layer, not here.
  return { day: input.today, horizonDays: input.horizonDays, campaigns, atRisk, millable: [], trend: input.trend }
}

// ── DB wiring ────────────────────────────────────────────────────────────────

interface OrgMillingSettings {
  leadMillingDays: number
  cfg: WorkingDayConfig
  horizonDays: number
}

async function loadSettings(orgId: string, horizonOverride?: number): Promise<OrgMillingSettings> {
  const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
  const s = org?.settings ?? {}
  const leadMillingDays = s.leadTimeOffsetDays?.milling ?? 2
  // Horizon can't be shorter than the milling lead, or an order would enter the window already past
  // its last-millable day. An on-page override (horizonOverride) beats the org default when given.
  const base = horizonOverride != null && Number.isFinite(horizonOverride) ? horizonOverride : (s.millingHorizonDays ?? 5)
  const horizonDays = Math.max(leadMillingDays, base)
  return {
    leadMillingDays,
    horizonDays,
    cfg: { weeklyOffDays: s.weeklyOffDays ?? [0], holidays: s.holidays ?? [] },
  }
}

function addCalendarDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export async function computeMillingPlan(orgId: string, now: Date, horizonOverride?: number): Promise<MillingDemandResult> {
  const today = istDayKey(now)
  const { leadMillingDays, cfg, horizonDays } = await loadSettings(orgId, horizonOverride)
  const horizonEnd = new Date(`${addCalendarDays(today, horizonDays)}T23:59:59.999Z`)
  const todayStart = new Date(`${today}T00:00:00.000Z`)

  const [pos, jobs, configs, poolByVariety] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: ['review', 'created'] }, dispatchTargetDate: { $gte: todayStart, $lte: horizonEnd } }).lean().then(r => withoutVoid(orgId, r)),
    ProductionJob.find({ orgId }).select('_id packedUnits').lean(),
    ProductConfig.find({ orgId }).lean(),
    computeStock(orgId).then(stock => {
      // Net demand against USABLE physical flour = onHand − expired. Counting all of onHand was
      // wrong: it includes EXPIRED flour that can't fulfil an order (sharbati had 4760 kg on hand,
      // all of it expired → hid 3546 kg of real milling demand). Using onHand−expired (rather than
      // qcPassedOnHand) still counts today's fresh pending-QC runs, so the campaign burns down live
      // as the miller records; if a run later fails QC or expires, the remaining pops back up. expiredKg
      // is now lot-accurate (FEFO-netted per computeStock), so already-drawn expired lots no longer inflate it.
      const pool: Record<string, number> = {}
      for (const [variety, v] of Object.entries(stock)) {
        const s = v as { onHand: number; expiredKg?: number }
        pool[variety] = Math.max(0, s.onHand - (s.expiredKg ?? 0))
      }
      return pool
    }),
  ])

  // Net each PO line by ITS OWN job's packed units (line.jobId → ProductionJob.packedUnits), NOT by
  // all-time packed-for-the-SKU. A recurring SKU has hundreds of historical jobs; summing them zeroes
  // every fresh order. (The coverage engine still nets by SKU — a known imprecision we don't inherit
  // here.) A line with no job yet (review-stage PO) counts as fully unproduced.
  const packedByJob = new Map<string, number>()
  for (const j of jobs) packedByJob.set(String(j._id), j.packedUnits ?? 0)
  const cfgByKey = new Map(configs.map(c => [c.productKey as string, c]))

  const lines: MillOrderLine[] = []
  for (const po of pos) {
    const due: Date = po.dispatchTargetDate ?? now
    const dueIso = due.toISOString().slice(0, 10)
    // last-millable day = dispatch − milling lead, in working days (clamped in the aggregator via <today)
    const lastMillableDay = subtractWorkingDays(dueIso, leadMillingDays, cfg).toISOString().slice(0, 10)
    const clientName = po.clientName ?? ''
    const poNumber = po.poNumber ?? String(po._id)
    for (const line of (po.lines ?? [])) {
      const packed = (line as { jobId?: unknown }).jobId ? (packedByJob.get(String((line as { jobId?: unknown }).jobId)) ?? 0) : 0
      const remainingUnits = Math.max(0, Number(line.qty ?? 0) - packed)
      if (remainingUnits <= 0 || !line.grainVariety) continue
      const finishedKg = (remainingUnits * Number(line.packSizeGrams ?? 0)) / 1000
      if (finishedKg <= 0) continue
      const cfg2 = cfgByKey.get(line.grainVariety)
      const push = (variety: string, kg: number, fromBlend: boolean) => {
        if (kg <= 0) return
        lines.push({ poNumber, clientName, clientSku: line.clientSku, variety, flourKg: kg, dueDate: dueIso, lastMillableDay, fromBlend })
      }
      if (cfg2 && cfg2.productType === 'blend') {
        // fan the blend's flour into its component milled varieties (grain/intermediate only)
        for (const c of (cfg2.blendRecipe ?? []) as { kind: string; ref: string; fraction: number }[]) {
          if (c.kind === 'grain' || c.kind === 'intermediate') push(c.ref, finishedKg * c.fraction, true)
        }
      } else {
        // milled (or unconfigured but variety-tagged): the flour variety IS the product key
        push(line.grainVariety, finishedKg, false)
      }
    }
  }

  // production history: SubLot by (variety, plannedForDay) over the last 7 days + today
  const days: string[] = []
  for (let i = 7; i >= 0; i--) days.push(addCalendarDays(today, -i))
  const yesterday = addCalendarDays(today, -1)
  const histLots = await SubLot.find({ orgId, plannedForDay: { $in: days }, reversedAt: { $exists: false } }).select('variety kg plannedForDay').lean()
  const producedTodayByVariety: Record<string, number> = {}
  const producedByVarietyLast7: Record<string, number> = {}
  let todayKg = 0, yesterdayKg = 0, last7Kg = 0
  for (const l of histLots) {
    const kg = l.kg ?? 0
    if (!l.variety) continue
    if (l.plannedForDay === today) { producedTodayByVariety[l.variety] = (producedTodayByVariety[l.variety] ?? 0) + kg; todayKg += kg }
    else {
      producedByVarietyLast7[l.variety] = (producedByVarietyLast7[l.variety] ?? 0) + kg
      last7Kg += kg
      if (l.plannedForDay === yesterday) yesterdayKg += kg
    }
  }
  const norm7ByVariety: Record<string, number> = {}
  for (const [v, kg] of Object.entries(producedByVarietyLast7)) norm7ByVariety[v] = kg / 7

  const plan = await ProductionPlan.findOne({ orgId, day: today }).lean()
  const committedByVariety: Record<string, number> = {}
  for (const l of (plan?.lines ?? []) as { variety: string; targetKg: number }[]) committedByVariety[l.variety] = l.targetKg

  const result = aggregateMillingDemand({
    today, horizonDays, lines, poolByVariety,
    producedTodayByVariety, committedByVariety, norm7ByVariety,
    trend: { todayKg, yesterdayKg, avg7Kg: last7Kg / 7 },
  })

  // The full millable universe: one row per milled variety (blends are assembled, not milled). Lets
  // the planner mill to stock beyond current orders — covered varieties and no-order varieties alike.
  // Use `!== 'blend'` (not `=== 'milled'`) so legacy configs with a missing productType still count,
  // matching GET /plan's `productType: { $ne: 'blend' }`.
  const demandVarieties = new Set(result.campaigns.map(c => c.variety))
  const seenVarieties = new Set<string>()
  const millable: MillableVariety[] = []
  for (const c of configs) {
    if (c.productType === 'blend') continue
    const variety = c.productKey as string
    if (!variety || seenVarieties.has(variety)) continue
    seenVarieties.add(variety)
    const committed = committedByVariety[variety]
    millable.push({
      variety,
      poolKg: poolByVariety[variety] ?? 0,
      producedKg: producedTodayByVariety[variety] ?? 0,
      committedKg: committed === undefined ? null : committed,
      norm7Kg: norm7ByVariety[variety] ?? 0,
      hasDemand: demandVarieties.has(variety),
    })
  }
  millable.sort((a, b) => a.variety.localeCompare(b.variety))

  return { ...result, millable }
}
