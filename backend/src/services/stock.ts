import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import ProductConfig from '../models/ProductConfig'
import StockAdjustment from '../models/StockAdjustment'
import Task from '../models/Task'
import { subLotKg } from './subLotKg'
import { splitRemaining, type LotInput } from './lotRemaining'
import { computeNonMilledSet } from './milledVarieties'

export interface VarietyStock {
  produced: number
  consumed: number
  adjustments: number
  onHand: number
  // W2: on-hand restricted to QC-passed intermediate flour (produced from sub-lots that cleared the
  // moisture gate). The fill availability gate uses this; the stock page shows onHand − qcPassedOnHand
  // as "pending QC". producedQcPassed defaults to `produced` when a caller doesn't supply it.
  qcPassedOnHand: number
  // Lot-expiry: gross kg of QC-passed produce that has EXPIRED (excluded from qcPassedOnHand / not
  // drawable). Advisory display figure so the stock page can show expired stock distinctly from
  // pending-QC stock rather than bundling both into (onHand − qcPassedOnHand). Defaults to 0.
  expiredKg: number
}

// on-hand per variety = produced - consumed + adjustments. qcPassedOnHand uses only QC-passed produce.
export function combineStock(
  produced: Record<string, number>,
  consumed: Record<string, number>,
  adjustments: Record<string, number>,
  producedQcPassed?: Record<string, number>,
  producedExpired?: Record<string, number>,
): Record<string, VarietyStock> {
  const varieties = new Set<string>([
    ...Object.keys(produced), ...Object.keys(consumed), ...Object.keys(adjustments),
  ])
  const out: Record<string, VarietyStock> = {}
  for (const v of varieties) {
    const p = produced[v] ?? 0
    const c = consumed[v] ?? 0
    const a = adjustments[v] ?? 0
    const pq = producedQcPassed ? (producedQcPassed[v] ?? 0) : p
    const onHand = p - c + a
    // qcPassedOnHand is a physical quantity: it can't be negative, nor exceed what's on hand. The raw
    // residual (pq - c + a) subtracts ALL consumption from only the QC-passed slice of produce, so it
    // underflows negative whenever pending-QC flour has already been consumed (soft-gate era, or legacy
    // jobs whose qm_flour_moisture_test never ran to flip qcPassed). Clamp to [0, onHand] — a negative
    // clamps to 0 (none of the on-hand stock is drawable), which also makes the "pending QC" figure the
    // stock page derives (onHand − qcPassedOnHand) land at onHand instead of a nonsensical > onHand.
    // Expired: gross QC-passed-but-expired kg, but never more than the not-drawable remainder
    // (onHand − qcPassedOnHand) so the page's pending-QC = (remainder − expired) can't go negative.
    const qcPassedOnHand = Math.max(0, Math.min(onHand, pq - c + a))
    const expiredKg = Math.max(0, Math.min(producedExpired?.[v] ?? 0, onHand - qcPassedOnHand))
    out[v] = { produced: p, consumed: c, adjustments: a, onHand, qcPassedOnHand, expiredKg }
  }
  return out
}

export interface DayPoint { day: string; supply: number; demand: number }
export interface Projection {
  shortfallDay: string | null
  points: { day: string; balance: number }[]
}

// Walk days forward; balance carries over. shortfallDay = first day the balance drops below the
// safety-stock floor `minKg` (default 0). The starting balance is checked too — being underwater
// today (incl. negative on-hand) is itself a shortfall, surfaced as `todayIso`.
export function walkProjection(onHand: number, days: DayPoint[], minKg = 0, todayIso?: string): Projection {
  let balance = onHand
  let shortfallDay: string | null = balance < minKg ? (todayIso ?? days[0]?.day ?? null) : null
  const points: { day: string; balance: number }[] = []
  for (const d of days) {
    balance += d.supply - d.demand
    points.push({ day: d.day, balance })
    if (balance < minKg && shortfallDay === null) shortfallDay = d.day
  }
  return { shortfallDay, points }
}

// Derive current on-hand stock per grainVariety for an org, from existing primitives.
export async function computeStock(orgId: string): Promise<Record<string, VarietyStock>> {
  const [jobs, subs, kgConfigs, adjustments, fills] = await Promise.all([
    ProductionJob.find({ orgId }).select('_id grainVariety productionMode packSizeGrams packedTotalKg qty'),
    // Reversed (corrected) lots are excluded from all pool math at the query level.
    SubLot.find({ orgId, reversedAt: { $exists: false } }).select('jobId variety drumCount kg qcPassed expiresAt createdAt writeOffKg'),
    ProductConfig.find({ orgId }).select('productKey kgPerDrum productType blendRecipe'),
    StockAdjustment.find({ orgId }).select('grainVariety deltaKg'),
    // W4: in-progress packed-units come from the fill tally (in-flight jobs) or the merged Pack card
    // tally (new-graph jobs). Completed jobs use packedTotalKg below, so this only matters mid-pack.
    PackTally.find({ orgId, taskType: { $in: ['packer_fill_pouches', 'packer_box_and_carton'] } }).select('jobId taskType count'),
  ])

  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const kgPerDrum = new Map(kgConfigs.map(c => [c.get('productKey') as string, c.get('kgPerDrum') as number]))

  const blendByVariety = new Map<string, { kind: string; ref: string; fraction: number }[]>(
    kgConfigs
      .filter(c => (c.get('productType') as string) === 'blend')
      .map(c => [c.get('productKey') as string, (c.get('blendRecipe') as { kind: string; ref: string; fraction: number }[]) ?? []]),
  )

  const produced: Record<string, number> = {}
  const lotsByVariety: Record<string, LotInput[]> = {}  // per-variety lots for the FEFO expired/drawable split
  const consumed: Record<string, number> = {}
  const adj: Record<string, number> = {}

  // Produced: each sub-lot's drums × kgPerDrum(variety), attributed to its job's variety.
  // Physical `produced`/onHand always counts the lot (it's really there); the DRAWABLE qcPassed pool
  // additionally excludes EXPIRED lots (hard block) so the fill/pack gate 409s when only expired flour
  // remains. Expired stock then shows on the stock page as the (onHand − drawable) non-drawable remainder.
  const now = new Date()
  const producedByJob = new Map<string, number>()
  for (const sl of subs) {
    const job = jobById.get(String(sl.get('jobId')))
    // Plan-driven milling: prefer the lot's own `variety` (job-less lots have no job to join); fall
    // back to the producing job's grainVariety for legacy job-stamped lots.
    const variety = (sl.get('variety') as string | undefined) ?? (job?.get('grainVariety') as string | undefined)
    if (!variety) continue
    const perDrum = kgPerDrum.get(variety) ?? 0
    const grossKg = subLotKg(sl.get('kg'), sl.get('drumCount'), perDrum)
    // Physical write-down (reconciliation) reduces the lot's effective produce. Blend math below stays
    // GROSS — a write-down reconciles physical intermediate stock, not a blend job's recorded output.
    const writeOffKg = (sl.get('writeOffKg') as number) ?? 0
    const effectiveKg = Math.max(0, grossKg - writeOffKg)
    produced[variety] = (produced[variety] ?? 0) + effectiveKg
    ;(lotsByVariety[variety] ??= []).push({
      _id: sl.get('_id'), expiresAt: sl.get('expiresAt'), createdAt: sl.get('createdAt'),
      qcPassed: sl.get('qcPassed'), effectiveKg,
    })
    if (job) producedByJob.set(String(job._id), (producedByJob.get(String(job._id)) ?? 0) + grossKg)
  }

  // Blend consumption: each blend job draws its INTERMEDIATE components by recipe fraction × its output.
  // (Additive components are debited to raw stock by consumeBlend, not here.)
  for (const job of jobs) {
    const variety = job.get('grainVariety') as string | undefined
    const recipe = variety ? blendByVariety.get(variety) : undefined
    if (!recipe?.length) continue
    const outputKg = producedByJob.get(String(job._id)) ?? 0
    if (outputKg <= 0) continue
    for (const c of recipe) {
      // 'grain' (milled to order) and 'intermediate' are both drawn from the derived flour pool.
      if (c.kind !== 'intermediate' && c.kind !== 'grain') continue
      consumed[c.ref] = (consumed[c.ref] ?? 0) + outputKg * c.fraction
    }
  }

  // In-progress packed units per job (used when packing not yet finalized). Prefer the fill tally
  // (in-flight jobs) and fall back to the merged Pack card tally (new-graph jobs) — never sum both,
  // since they'd be the same physical units counted twice for a job mid-transition.
  const fillByJob = new Map<string, number>(), packByJob = new Map<string, number>()
  for (const f of fills) {
    const k = String(f.get('jobId'))
    const m = (f.get('taskType') as string) === 'packer_fill_pouches' ? fillByJob : packByJob
    m.set(k, (m.get(k) ?? 0) + (f.get('count') as number))
  }
  const fillUnitsByJob = new Map<string, number>()
  for (const k of new Set([...fillByJob.keys(), ...packByJob.keys()])) {
    fillUnitsByJob.set(k, fillByJob.has(k) ? fillByJob.get(k)! : (packByJob.get(k) ?? 0))
  }

  // Consumed: completed packing uses packedTotalKg; in-progress packing uses fill PackTally.
  for (const job of jobs) {
    const variety = job.get('grainVariety') as string | undefined
    if (!variety) continue
    const packedTotalKg = job.get('packedTotalKg') as number | undefined
    let kg = 0
    if (packedTotalKg != null && packedTotalKg > 0) {
      kg = packedTotalKg
    } else {
      const units = fillUnitsByJob.get(String(job._id)) ?? 0
      const packSize = (job.get('packSizeGrams') as number) ?? 0
      kg = (units * packSize) / 1000
    }
    if (kg > 0) consumed[variety] = (consumed[variety] ?? 0) + kg
  }

  // Adjustments: signed deltas per variety.
  for (const a of adjustments) {
    const v = a.get('grainVariety') as string
    adj[v] = (adj[v] ?? 0) + (a.get('deltaKg') as number)
  }

  // onHand total stays produced − consumed + adj. Override the expired/drawable split with a
  // lot-accurate FEFO net so already-drawn (incl. expired) lots stop showing as stock.
  const base = combineStock(produced, consumed, adj)
  // Repack/outsourced varieties are never milled — their stock lives in the raw-material ledger, not
  // the flour pool. Drop them so they can't surface as phantom "milled flour" (the Stock page, the
  // adjustment datalist, and shortfall projection all derive from these keys).
  const nonMilled = computeNonMilledSet(
    jobs.map(j => ({ grainVariety: j.get('grainVariety'), productionMode: j.get('productionMode') })),
    Object.keys(lotsByVariety),
  )
  const out: Record<string, VarietyStock> = {}
  for (const v of Object.keys(base)) {
    if (nonMilled.has(v)) continue
    const split = splitRemaining(lotsByVariety[v] ?? [], consumed[v] ?? 0, now)
    const onHand = base[v].onHand
    // Manual StockAdjustments (found-stock / reconciliation deltas) aren't tied to any lot — there's no
    // QC gate for them to clear, so fold them straight into the drawable bucket, same as the prior
    // (pq - c + a) formula did. Without this, a variety whose stock is purely adjustment-sourced (no
    // SubLot at all) would see splitRemaining([], ...) return 0 and lose all drawable stock.
    const qcPassedOnHand = Math.max(0, Math.min(onHand, split.qcPassedOnHand + (adj[v] ?? 0)))
    const expiredKg = Math.max(0, Math.min(onHand - qcPassedOnHand, split.expiredKg))
    out[v] = { ...base[v], qcPassedOnHand, expiredKg }
  }
  return out
}

export interface VarietyProjection {
  onHand: number
  minStockKg: number
  shortfallDay: string | null
  points: { day: string; balance: number }[]
}

const isoDay = (d: Date) => new Date(d).toISOString().slice(0, 10)

// Walk the next `horizonDays` for each variety: + sieving supply, - packing demand, from due dates.
export async function projectShortfall(
  orgId: string,
  stock: Record<string, VarietyStock>,
  horizonDays: number,
): Promise<Record<string, VarietyProjection>> {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0)
  const end = new Date(today); end.setUTCDate(end.getUTCDate() + horizonDays)
  const startIso = isoDay(today), endIso = isoDay(end)

  const tasks = await Task.find({
    orgId,
    // W4: flour demand comes from the fill step (in-flight jobs) or the merged Pack card (new-graph
    // jobs); sieve_run is the supply side. box_and_carton demand is skipped for jobs that have a fill
    // task (their draw is modeled at fill) so a mid-transition job isn't double-counted.
    taskType: { $in: ['packer_fill_pouches', 'packer_box_and_carton', 'siever_sieve_run'] },
    status: { $nin: ['done', 'expired'] },
    dueDate: { $ne: null },
  }).select('jobId taskType dueDate')

  const fillTaskJobIds = new Set(
    (await Task.find({ orgId, taskType: 'packer_fill_pouches' }).select('jobId').lean()).map(t => String(t.jobId)),
  )
  const jobs = await ProductionJob.find({ orgId }).select('_id grainVariety qty')
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  // Per-variety safety-stock floor from intermediate-goods config (productKey = grainVariety).
  const cfgs = await ProductConfig.find({ orgId }).select('productKey minStockKg')
  const minByVariety = new Map(cfgs.map(c => [String(c.get('productKey')), (c.get('minStockKg') as number) ?? 0]))

  // variety -> day -> { supply, demand }
  const byVarDay = new Map<string, Map<string, { supply: number; demand: number }>>()
  for (const t of tasks) {
    const due = t.get('dueDate') as Date | undefined
    if (!due) continue
    const day = isoDay(due)
    if (day < startIso || day > endIso) continue
    const tt = t.get('taskType') as string
    // In-flight jobs draw at fill — skip their Pack card so demand isn't counted twice.
    if (tt === 'packer_box_and_carton' && fillTaskJobIds.has(String(t.get('jobId')))) continue
    const job = jobById.get(String(t.get('jobId')))
    const variety = job?.get('grainVariety') as string | undefined
    if (!variety) continue
    const qty = (job?.get('qty') as number) ?? 0
    if (!byVarDay.has(variety)) byVarDay.set(variety, new Map())
    const dayMap = byVarDay.get(variety)!
    if (!dayMap.has(day)) dayMap.set(day, { supply: 0, demand: 0 })
    const cell = dayMap.get(day)!
    if (tt === 'packer_fill_pouches' || tt === 'packer_box_and_carton') cell.demand += qty
    else cell.supply += qty
  }

  const out: Record<string, VarietyProjection> = {}
  const varieties = new Set<string>([...Object.keys(stock), ...byVarDay.keys()])
  for (const variety of varieties) {
    const dayMap = byVarDay.get(variety) ?? new Map<string, { supply: number; demand: number }>()
    const days: DayPoint[] = [...dayMap.keys()].sort().map(day => ({ day, ...dayMap.get(day)! }))
    const onHand = stock[variety]?.onHand ?? 0
    const minStockKg = minByVariety.get(variety) ?? 0
    const proj = walkProjection(onHand, days, minStockKg, startIso)
    out[variety] = { onHand, minStockKg, shortfallDay: proj.shortfallDay, points: proj.points }
  }
  return out
}
