import MillRun from '../models/MillRun'
import PackTally from '../models/PackTally'
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'
import PoDraft from '../models/PoDraft'
import type { ThroughputTile, ProductRollup, OrderCard, OrderLine } from './dailyReview'
import { computeJobFillKg, soCode, bucketByDispatch, skuName } from './productionProgress'
import { startOfIstDay } from './fgValueReport'

const H = 3600 * 1000

function deltaPct(cur: number, prev: number): number | null {
  if (prev === 0) return null
  return Math.round(((cur - prev) / prev) * 100)
}


// dispatched units per job — summed across dispatched challans (for the "shipped" fill segment)
async function shippedUnitsByJobMap(orgId: string, jobIds: any[]): Promise<Map<string, number>> {
  const chs = await Challan.find({ orgId, status: 'dispatched', 'lines.jobId': { $in: jobIds } }).select('lines').lean()
  const m = new Map<string, number>()
  for (const ch of chs) for (const l of ((ch as any).lines ?? [])) {
    if (!l.jobId) continue
    const k = String(l.jobId)
    m.set(k, (m.get(k) ?? 0) + (l.dispatchedUnits ?? 0))
  }
  return m
}

export async function computeThroughput24h(orgId: string, now: Date): Promise<ThroughputTile[]> {
  // Window = [start of yesterday 00:00 IST, now] — always covers the full prior day plus
  // today-so-far, so it never reads zero in the morning (today empty) or the evening
  // (a rolling-24h would have dropped yesterday's shift). Delta compares the equal-length
  // span immediately before curFrom.
  //
  // Throughput = ACTUAL production events (grain loaded, flour sieved, pouches coded/packed,
  // units dispatched) timestamped by when they happened — NOT the planned target of "done"
  // tasks. That distinction matters two ways: (1) it counts work-in-progress the moment it's
  // logged instead of waiting for a whole task/run to be marked done, and (2) it avoids the
  // double-count where one physical mill/sieve run fans out to many per-SKU sibling tasks that
  // each carry the job's planned qty — summing those `volume`s wildly overstated throughput.
  const curFrom = new Date(startOfIstDay(now).getTime() - DAY)
  const prevFrom = new Date(curFrom.getTime() - (now.getTime() - curFrom.getTime()))
  const inCur = (d?: Date | null) => !!d && d >= curFrom && d < now
  const inPrev = (d?: Date | null) => !!d && d >= prevFrom && d < curFrom
  const tiles: ThroughputTile[] = []

  // milled — kg of grain actually put through the mill, by hopper-load time
  {
    const runs = await MillRun.find({ orgId, 'hopperLoads.at': { $gte: prevFrom, $lt: now } })
      .select('hopperLoads').lean()
    let cur = 0, prev = 0
    const curRuns = new Set<string>()
    for (const r of runs) {
      for (const l of (((r as any).hopperLoads ?? []) as Array<{ kg?: number; at?: Date }>)) {
        const at = l.at ? new Date(l.at) : null
        const kg = Number(l.kg) || 0
        if (inCur(at)) { cur += kg; curRuns.add(String((r as any)._id)) }
        else if (inPrev(at)) prev += kg
      }
    }
    tiles.push({ stage: 'milled', value: cur, unit: 'kg', count: curRuns.size, countLabel: `${curRuns.size} runs`, deltaPct: deltaPct(cur, prev) })
  }

  // sieved — kg of flour actually logged into sub-lots, by creation time
  {
    const lots = await SubLot.find({ orgId, createdAt: { $gte: prevFrom, $lt: now } })
      .select('kg jobId createdAt').lean()
    let cur = 0, prev = 0
    const curJobs = new Set<string>()
    for (const l of lots) {
      const at = (l as any).createdAt as Date
      const kg = Number((l as any).kg) || 0
      if (inCur(at)) { cur += kg; curJobs.add(String((l as any).jobId)) }
      else if (inPrev(at)) prev += kg
    }
    tiles.push({ stage: 'sieved', value: cur, unit: 'kg', count: curJobs.size, countLabel: `${curJobs.size} runs`, deltaPct: deltaPct(cur, prev) })
  }

  // batch_coded / packed — units actually logged via incremental pack tallies, by entry time
  for (const [stage, taskType] of [['batch_coded', 'packer_code_all_pouches'], ['packed', 'packer_box_and_carton']] as const) {
    const tallies = await PackTally.find({ orgId, taskType, createdAt: { $gte: prevFrom, $lt: now } })
      .select('count jobId createdAt').lean()
    let cur = 0, prev = 0
    const curJobs = new Set<string>()
    for (const t of tallies) {
      const at = (t as any).createdAt as Date
      const c = Number((t as any).count) || 0
      if (inCur(at)) { cur += c; curJobs.add(String((t as any).jobId)) }
      else if (inPrev(at)) prev += c
    }
    tiles.push({ stage, value: cur, unit: 'units', count: curJobs.size, countLabel: `${curJobs.size} runs`, deltaPct: deltaPct(cur, prev) })
  }

  // dispatched — units on dispatched challans, by dispatch time (already event-based)
  const challans = await Challan.find({ orgId, status: 'dispatched', dispatchedAt: { $gte: prevFrom, $lt: now } })
    .select('dispatchedAt lines').lean()
  let dCur = 0, dPrev = 0, dCount = 0
  for (const ch of challans) {
    const units = ((ch as any).lines ?? []).reduce((s: number, l: any) => s + (l.dispatchedUnits ?? 0), 0)
    if (inCur((ch as any).dispatchedAt)) { dCur += units; dCount += 1 }
    else if (inPrev((ch as any).dispatchedAt)) dPrev += units
  }
  tiles.push({ stage: 'dispatched', value: dCur, unit: 'units', count: dCount, countLabel: `${dCount} shipments`, deltaPct: deltaPct(dCur, dPrev) })

  return tiles
}

export async function computeProductFill(orgId: string): Promise<ProductRollup[]> {
  // The committed demand of OPEN sales orders (PoDraft status review/created), keyed to the
  // job each ORDER LINE points at — regardless of that job's own status (an SO stays open
  // until its last job is done, so completed/dispatched lines still count and read as packed).
  // We read po.lines, NOT createdJobIds: createdJobIds also holds makeup/child jobs
  // (parentJobId set) that re-produce part of an existing line, which would double-count the
  // target — the same source the per-SO cards use, so the two views agree.
  const openSos = await PoDraft.find({ orgId, status: { $in: ['review', 'created'] } }).select('lines').lean()
  // jobId → its owning SO, so a product's SO count is DISTINCT sales orders, not job lines.
  const soByJob = new Map<string, string>()
  const jobIdSet = new Set<string>()
  for (const p of openSos as any[]) {
    for (const l of (p.lines ?? [])) {
      if (!l.jobId) continue
      const jid = String(l.jobId)
      jobIdSet.add(jid)
      if (!soByJob.has(jid)) soByJob.set(jid, String(p._id))
    }
  }
  const jobIds = [...jobIdSet]
  const jobs = await ProductionJob.find({ _id: { $in: jobIds } })
    .select('grainVariety product clientSku targetUnits packSizeGrams milledTotalKg packedTotalKg').lean()
  const subLots = await SubLot.find({ jobId: { $in: jobIds } }).select('jobId kg').lean()
  const sievedByJob = new Map<string, number>()
  for (const sl of subLots) {
    const k = String((sl as any).jobId)
    sievedByJob.set(k, (sievedByJob.get(k) ?? 0) + ((sl as any).kg ?? 0))
  }
  const shippedByJob = await shippedUnitsByJobMap(orgId, jobIds)

  const byVariety = new Map<string, ProductRollup>()
  const soSetByKey = new Map<string, Set<string>>()
  for (const j of jobs) {
    // group milled items by variety (one bar per grain — you mill it once); non-milled
    // items (spices/repack, no variety) keep their own identity via product/SKU
    const key = String((j as any).grainVariety || (j as any).product || (j as any).clientSku || 'unknown')
    const displayName = String((j as any).product || (j as any).grainVariety || (j as any).clientSku || 'Unknown')
    const packG = Number((j as any).packSizeGrams ?? 0)
    const fill = computeJobFillKg(
      { targetUnits: (j as any).targetUnits ?? 0, packSizeGrams: packG, milledTotalKg: (j as any).milledTotalKg ?? 0, packedTotalKg: (j as any).packedTotalKg ?? 0 },
      sievedByJob.get(String(j._id)) ?? 0,
      ((shippedByJob.get(String(j._id)) ?? 0) * packG) / 1000,
    )
    const row = byVariety.get(key) ?? { product: displayName, targetKg: 0, milledKg: 0, sievedKg: 0, packedKg: 0, shippedKg: 0, openSoCount: 0 }
    row.targetKg += fill.targetKg
    row.milledKg += fill.milledKg
    row.sievedKg += fill.sievedKg
    row.packedKg += fill.packedKg
    row.shippedKg += fill.shippedKg
    byVariety.set(key, row)
    const soId = soByJob.get(String(j._id))
    if (soId) {
      const set = soSetByKey.get(key) ?? new Set<string>()
      set.add(soId)
      soSetByKey.set(key, set)
    }
  }
  for (const [key, row] of byVariety) row.openSoCount = soSetByKey.get(key)?.size ?? 0
  return [...byVariety.values()].sort((a, b) => (a.packedKg / (a.targetKg || 1)) - (b.packedKg / (b.targetKg || 1)))
}

const DAY = 24 * H

export async function computeOrders(orgId: string, now: Date): Promise<OrderCard[]> {
  const lo = new Date(now.getTime() - 7 * DAY)
  const hi = new Date(now.getTime() + 7 * DAY)
  // Carousel spans 7 days past → 7 days future by dispatch date. Include CLOSED SOs
  // (completed/expired) too, not just open ones — past-window SOs have usually closed once
  // dispatched, so an open-only filter left the past side of the carousel empty. Discarded SOs
  // are excluded. Closed SOs keep their lines + jobs, so they render their historical fill.
  const pos = await PoDraft.find({
    orgId, status: { $in: ['review', 'created', 'completed', 'expired'] },
    dispatchTargetDate: { $gte: lo, $lte: hi },
  }).sort({ dispatchTargetDate: 1 }).lean()

  // gather jobs referenced by all lines, + their sieved totals
  const jobIds = pos.flatMap(po => ((po as any).lines ?? []).map((l: any) => l.jobId).filter(Boolean))
  const jobs = await ProductionJob.find({ _id: { $in: jobIds } })
    .select('targetUnits packSizeGrams milledTotalKg packedTotalKg').lean()
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const subLots = await SubLot.find({ jobId: { $in: jobIds } }).select('jobId kg').lean()
  const sievedByJob = new Map<string, number>()
  for (const sl of subLots) {
    const k = String((sl as any).jobId)
    sievedByJob.set(k, (sievedByJob.get(k) ?? 0) + ((sl as any).kg ?? 0))
  }
  const shippedByJob = await shippedUnitsByJobMap(orgId, jobIds)

  const cards: OrderCard[] = []
  for (const po of pos) {
    const dd: Date | null = (po as any).dispatchTargetDate ?? null
    let requiredUnits = 0, shippedUnits = 0
    const lines: OrderLine[] = ((po as any).lines ?? []).map((l: any) => {
      const job = l.jobId ? jobById.get(String(l.jobId)) : undefined
      const packG = Number(l.packSizeGrams ?? (job as any)?.packSizeGrams ?? 0)
      const reqUnits = Number(l.qty ?? 0)
      const shipUnits = job ? (shippedByJob.get(String((job as any)._id)) ?? 0) : 0
      const fill = computeJobFillKg(
        {
          targetUnits: reqUnits,
          packSizeGrams: packG,
          milledTotalKg: (job as any)?.milledTotalKg ?? 0,
          packedTotalKg: (job as any)?.packedTotalKg ?? 0,
        },
        job ? (sievedByJob.get(String((job as any)._id)) ?? 0) : 0,
        (shipUnits * packG) / 1000,
      )
      requiredUnits += reqUnits
      shippedUnits += shipUnits
      return { product: skuName(l.productLabel, l.clientSku, Number(l.packSizeGrams ?? 0)), ...fill }
    })
    const totals = {
      requiredUnits, shippedUnits,
      requiredKg: lines.reduce((s, x) => s + x.targetKg, 0),
      shippedKg: lines.reduce((s, x) => s + x.shippedKg, 0),
    }
    // sourcePos holds the individual customer POs; the top-level poNumber is their
    // concatenation ("A + B + C"), so prefer the source list and only fall back to
    // poNumber for single-PO runs — otherwise the concatenation repeats the individuals.
    const srcPos = (((po as any).sourcePos ?? []).map((s: any) => s.poNumber)).filter(Boolean).map(String)
    const poNumbers = srcPos.length > 0
      ? [...new Set<string>(srcPos)]
      : ((po as any).poNumber ? [String((po as any).poNumber)] : [])
    cards.push({
      soCode: soCode((po as any).clientName ?? '', dd ?? now),
      customer: (po as any).clientName ?? '',
      dispatchDate: dd ? dd.toISOString() : '',
      poNumbers,
      bucket: bucketByDispatch(dd, now),
      status: (po as any).status,
      lines,
      totals,
    })
  }
  return cards
}
