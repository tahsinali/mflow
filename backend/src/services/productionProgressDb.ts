import { withoutVoid } from './voidPos'
import MillRun from '../models/MillRun'
import PackTally from '../models/PackTally'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'
import PoDraft from '../models/PoDraft'
import type { ThroughputTile, ProductRollup, OrderCard, OrderLine } from './dailyReview'
import { computeJobFillKg, soCode, bucketByDispatch, skuName } from './productionProgress'

const H = 3600 * 1000

function deltaPct(cur: number, prev: number): number | null {
  if (prev === 0) return null
  return Math.round(((cur - prev) / prev) * 100)
}


// dispatched units per job — summed across dispatched challans (for the "shipped" fill segment)
async function shippedUnitsByJobMap(orgId: string, jobIds: any[]): Promise<Map<string, number>> {
  const chs = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, 'lines.jobId': { $in: jobIds } }).select('lines').lean()
  const m = new Map<string, number>()
  for (const ch of chs) for (const l of ((ch as any).lines ?? [])) {
    if (!l.jobId) continue
    const k = String(l.jobId)
    m.set(k, (m.get(k) ?? 0) + (l.dispatchedUnits ?? 0))
  }
  return m
}

// Units logged per job for one pack stage (batch-code / apply-labels), summed across its tallies.
async function packTallyByJob(orgId: string, jobIds: any[], taskType: string): Promise<Map<string, number>> {
  const rows = await PackTally.find({ orgId, jobId: { $in: jobIds }, taskType }).select('jobId count').lean()
  const m = new Map<string, number>()
  for (const r of rows as any[]) { const k = String(r.jobId); m.set(k, (m.get(k) ?? 0) + (Number(r.count) || 0)) }
  return m
}

// Makeup children re-produce a short line's shortfall; each hangs off its short job via parentJobId
// and can chain (child → grandchild → …). Their PRODUCTION (milled/sieved/packed/shipped) and
// dispatches belong to the ORIGINAL line, but their TARGETS must not be added (the demand is the
// line's, counted once). buildChildrenIndex maps parent → direct children; subtreeIds returns every
// descendant id of a root line-job, inclusive of the root.
export function buildChildrenIndex(jobs: Array<{ _id: any; parentJobId?: any }>): Map<string, string[]> {
  const idx = new Map<string, string[]>()
  for (const j of jobs) {
    const p = (j as any).parentJobId ? String((j as any).parentJobId) : null
    if (!p) continue
    const arr = idx.get(p)
    if (arr) arr.push(String(j._id))
    else idx.set(p, [String(j._id)])
  }
  return idx
}
export function subtreeIds(rootId: string, childrenByParent: Map<string, string[]>): string[] {
  const out: string[] = []
  const stack = [rootId]
  const seen = new Set<string>()
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    for (const c of (childrenByParent.get(id) ?? [])) stack.push(c)
  }
  return out
}

// Rolling last-24h window — the daily-review payload default + the range selector's default preset.
export async function computeThroughput24h(orgId: string, now: Date): Promise<ThroughputTile[]> {
  return computeThroughput(orgId, new Date(now.getTime() - 24 * H), now)
}

export async function computeThroughput(orgId: string, from: Date, to: Date): Promise<ThroughputTile[]> {
  // Counts ACTUAL production events over an arbitrary [from, to) window. Delta compares the
  // equal-length span immediately before `from`.
  //
  // Throughput = ACTUAL production events (grain loaded, flour sieved, pouches coded/packed,
  // units dispatched) timestamped by when they happened — NOT the planned target of "done"
  // tasks. That distinction matters two ways: (1) it counts work-in-progress the moment it's
  // logged instead of waiting for a whole task/run to be marked done, and (2) it avoids the
  // double-count where one physical mill/sieve run fans out to many per-SKU sibling tasks that
  // each carry the job's planned qty — summing those `volume`s wildly overstated throughput.
  const span = to.getTime() - from.getTime()
  const prevFrom = new Date(from.getTime() - span)
  const inCur = (d?: Date | null) => !!d && d >= from && d < to
  const inPrev = (d?: Date | null) => !!d && d >= prevFrom && d < from
  const tiles: ThroughputTile[] = []
  // stage → (jobId → this-window qty), so each tile can drill into WHICH jobs made up its number.
  const perJob = new Map<string, Map<string, number>>()
  const bump = (stage: string, jobId: unknown, qty: number) => {
    if (!jobId) return
    let m = perJob.get(stage); if (!m) { m = new Map(); perJob.set(stage, m) }
    const k = String(jobId); m.set(k, (m.get(k) ?? 0) + qty)
  }
  // stage → newest in-window event time, so each tile can show its own "last updated".
  const lastAt = new Map<string, number>()
  const touch = (stage: string, at?: Date | null) => {
    if (!at) return
    const ms = at.getTime()
    if (ms > (lastAt.get(stage) ?? -Infinity)) lastAt.set(stage, ms)
  }
  const lastAtIso = (stage: string) => lastAt.has(stage) ? new Date(lastAt.get(stage)!).toISOString() : null

  // milled — kg of grain actually put through the mill. Two paths feed it, one number:
  //   (1) legacy task-card milling → MillRun.hopperLoads[].kg, by hopper-load time.
  //   (2) plan-driven Milling Production page (services/production.ts) → a job-less SubLot carrying
  //       grainUsedKg (grain in), by createdAt. It writes NO MillRun, so without this read the tile
  //       reads zero for every plan-driven run.
  // The two never overlap: legacy runs are MillRun-only (their sieve SubLots carry no grainUsedKg and
  // are job-stamped anyway); plan-driven runs are job-less SubLots with no MillRun. Reversed job-less
  // lots (a superseded correction — correctProductionRun stamps reversedAt) are excluded so a corrected
  // run's grain isn't counted twice, matching the authoritative pool math in stock.ts.
  {
    const runs = await MillRun.find({ orgId, 'hopperLoads.at': { $gte: prevFrom, $lt: to } })
      .select('hopperLoads jobId').lean()
    let cur = 0, prev = 0
    const curRuns = new Set<string>()
    for (const r of runs) {
      for (const l of (((r as any).hopperLoads ?? []) as Array<{ kg?: number; at?: Date }>)) {
        const at = l.at ? new Date(l.at) : null
        const kg = Number(l.kg) || 0
        if (inCur(at)) { cur += kg; curRuns.add(String((r as any)._id)); bump('milled', (r as any).jobId, kg); touch('milled', at) }
        else if (inPrev(at)) prev += kg
      }
    }
    const planLots = await SubLot.find({
      orgId, jobId: { $exists: false }, reversedAt: { $exists: false },
      createdAt: { $gte: prevFrom, $lt: to },
    }).select('grainUsedKg createdAt').lean()
    for (const l of planLots) {
      const at = (l as any).createdAt as Date
      const kg = Number((l as any).grainUsedKg) || 0
      if (kg <= 0) continue
      if (inCur(at)) { cur += kg; curRuns.add(String((l as any)._id)); touch('milled', at) }
      else if (inPrev(at)) prev += kg
    }
    tiles.push({ stage: 'milled', value: cur, unit: 'kg', count: curRuns.size, countLabel: `${curRuns.size} runs`, deltaPct: deltaPct(cur, prev), lastAt: lastAtIso('milled'), breakdown: [] })
  }

  // sieved — kg of flour actually logged into sub-lots, by creation time. Reversed lots (superseded
  // corrections) are excluded so a corrected run's flour isn't double-counted — same guard as milled
  // above and as stock.ts's pool math.
  {
    const lots = await SubLot.find({ orgId, reversedAt: { $exists: false }, createdAt: { $gte: prevFrom, $lt: to } })
      .select('kg jobId createdAt').lean()
    let cur = 0, prev = 0
    const curJobs = new Set<string>()
    for (const l of lots) {
      const at = (l as any).createdAt as Date
      const kg = Number((l as any).kg) || 0
      if (inCur(at)) { cur += kg; curJobs.add(String((l as any).jobId)); bump('sieved', (l as any).jobId, kg); touch('sieved', at) }
      else if (inPrev(at)) prev += kg
    }
    tiles.push({ stage: 'sieved', value: cur, unit: 'kg', count: curJobs.size, countLabel: `${curJobs.size} runs`, deltaPct: deltaPct(cur, prev), lastAt: lastAtIso('sieved'), breakdown: [] })
  }

  // batch_coded / labeled / packed — units actually logged via incremental pack tallies, by entry time
  for (const [stage, taskType] of [['batch_coded', 'packer_code_all_pouches'], ['labeled', 'packer_apply_labels'], ['packed', 'packer_box_and_carton']] as const) {
    const tallies = await PackTally.find({ orgId, taskType, createdAt: { $gte: prevFrom, $lt: to } })
      .select('count jobId createdAt').lean()
    let cur = 0, prev = 0
    const curJobs = new Set<string>()
    for (const t of tallies) {
      const at = (t as any).createdAt as Date
      const c = Number((t as any).count) || 0
      if (inCur(at)) { cur += c; curJobs.add(String((t as any).jobId)); bump(stage, (t as any).jobId, c); touch(stage, at) }
      else if (inPrev(at)) prev += c
    }
    tiles.push({ stage, value: cur, unit: 'units', count: curJobs.size, countLabel: `${curJobs.size} runs`, deltaPct: deltaPct(cur, prev), lastAt: lastAtIso(stage), breakdown: [] })
  }

  // dispatched — units on dispatched challans, by dispatch time (already event-based). Counts
  // reconciled/discrepancy too (DISPATCHED_STATUSES): those shipped, then got GRN'd — excluding them
  // undercounts the tile by everything already reconciled (often most of a day's dispatch).
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, dispatchedAt: { $gte: prevFrom, $lt: to } })
    .select('dispatchedAt lines').lean()
  let dCur = 0, dPrev = 0, dCount = 0
  for (const ch of challans) {
    const inC = inCur((ch as any).dispatchedAt), inP = inPrev((ch as any).dispatchedAt)
    if (!inC && !inP) continue
    let chUnits = 0
    for (const l of (((ch as any).lines ?? []) as any[])) {
      const u = l.dispatchedUnits ?? 0
      chUnits += u
      if (inC) bump('dispatched', l.jobId, u)
    }
    if (inC) { dCur += chUnits; dCount += 1; touch('dispatched', (ch as any).dispatchedAt) } else if (inP) dPrev += chUnits
  }
  tiles.push({ stage: 'dispatched', value: dCur, unit: 'units', count: dCount, countLabel: `${dCount} shipments`, deltaPct: deltaPct(dCur, dPrev), lastAt: lastAtIso('dispatched'), breakdown: [] })

  // Resolve job labels once and attach each tile's contributor breakdown (largest first).
  const allJobIds = [...new Set([...perJob.values()].flatMap((m) => [...m.keys()]))]
  const jobs = allJobIds.length
    ? await ProductionJob.find({ _id: { $in: allJobIds } }).select('shortId product grainVariety clientSku clientName packSizeGrams targetUnits').lean()
    : []
  const labelByJob = new Map<string, { label: string; client: string | null; shortId: string | null; targetUnits: number; packSizeGrams: number }>()
  for (const j of jobs as any[]) {
    // pack-size-qualified SKU name so same-product different-size jobs don't all read alike
    const sku = skuName(j.product || j.grainVariety, j.clientSku, Number(j.packSizeGrams) || 0)
    labelByJob.set(String(j._id), {
      shortId: j.shortId ?? null, label: sku || 'Unknown', client: j.clientName || null,
      targetUnits: Number(j.targetUnits) || 0, packSizeGrams: Number(j.packSizeGrams) || 0,
    })
  }
  for (const tile of tiles) {
    const m = perJob.get(tile.stage)
    if (!m) continue
    tile.breakdown = [...m.entries()]
      .map(([jid, qty]) => {
        const info = labelByJob.get(jid)
        // target in the tile's unit: units for pack stages, finished-flour kg for milled/sieved
        // (same basis as computeJobFillKg's targetKg = targetUnits × packSize)
        const target = info
          ? tile.unit === 'kg' ? Math.round((info.targetUnits * info.packSizeGrams) / 1000) : info.targetUnits
          : 0
        return { label: info?.label ?? 'Unknown', client: info?.client ?? null, shortId: info?.shortId ?? null, target, qty: tile.unit === 'kg' ? Math.round(qty) : qty }
      })
      .filter((b) => b.qty > 0)
      .sort((a, b) => b.qty - a.qty)
  }

  return tiles
}

export async function computeProductFill(orgId: string): Promise<ProductRollup[]> {
  // The committed demand of OPEN sales orders (PoDraft status review/created), keyed to the
  // job each ORDER LINE points at — regardless of that job's own status (an SO stays open
  // until its last job is done, so completed/dispatched lines still count and read as packed).
  // TARGET comes from the line jobs only (createdJobIds also holds makeup children, whose targets
  // would double-count the demand). PRODUCTION, though, must roll up the whole makeup subtree:
  // a short line's shortfall is re-produced (and dispatched) by child jobs, so their milled/
  // sieved/packed/shipped belong to the original line — otherwise a made-up line reads as barely
  // started even after most of it shipped.
  const openSos = await PoDraft.find({ orgId, status: { $in: ['review', 'created'] } })
    .select('poNumber clientGstin lines createdJobIds sourcePos.poNumber sourcePos.clientGstin sourcePos.lines.clientSku sourcePos.lines.qty').lean().then(r => withoutVoid(orgId, r))
  // jobId → its owning SO, so a product's SO count is DISTINCT sales orders, not job lines.
  const soByJob = new Map<string, string>()
  const lineJobIds = new Set<string>()   // roots — carry target
  const allJobIds = new Set<string>()     // roots + makeup children — carry production
  for (const p of openSos as any[]) {
    for (const l of (p.lines ?? [])) {
      if (!l.jobId) continue
      const jid = String(l.jobId)
      lineJobIds.add(jid)
      allJobIds.add(jid)
      if (!soByJob.has(jid)) soByJob.set(jid, String(p._id))
    }
    for (const id of (p.createdJobIds ?? [])) if (id) allJobIds.add(String(id))
  }
  const jobs = await ProductionJob.find({ _id: { $in: [...allJobIds] } })
    .select('grainVariety product clientSku targetUnits packSizeGrams milledTotalKg packedTotalKg parentJobId').lean()
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const childrenByParent = buildChildrenIndex(jobs)
  const subLots = await SubLot.find({ jobId: { $in: [...allJobIds] } }).select('jobId kg').lean()
  const sievedByJob = new Map<string, number>()
  for (const sl of subLots) {
    const k = String((sl as any).jobId)
    sievedByJob.set(k, (sievedByJob.get(k) ?? 0) + ((sl as any).kg ?? 0))
  }
  const shippedByJob = await shippedUnitsByJobMap(orgId, [...allJobIds])
  const codedByJob = await packTallyByJob(orgId, [...allJobIds], 'packer_code_all_pouches')
  const labeledByJob = await packTallyByJob(orgId, [...allJobIds], 'packer_apply_labels')

  const byVariety = new Map<string, ProductRollup>()
  const soSetByKey = new Map<string, Set<string>>()
  const keyOf = (j: any) => String(j.grainVariety || j.product || j.clientSku || 'unknown')
  const nameOf = (j: any) => String(j.product || j.grainVariety || j.clientSku || 'Unknown')
  for (const rootId of lineJobIds) {
    const j = jobById.get(rootId)
    if (!j) continue
    // group milled items by variety (one bar per grain — you mill it once); non-milled
    // items (spices/repack, no variety) keep their own identity via product/SKU
    const key = keyOf(j)
    const row = byVariety.get(key) ?? { product: nameOf(j), targetKg: 0, milledKg: 0, sievedKg: 0, codedKg: 0, labeledKg: 0, packedKg: 0, shippedKg: 0, openSoCount: 0, targetUnits: 0, codedUnits: 0, labeledUnits: 0 }
    // target: the line job's own demand, once
    row.targetKg += ((Number((j as any).targetUnits) || 0) * (Number((j as any).packSizeGrams) || 0)) / 1000
    row.targetUnits += Number((j as any).targetUnits) || 0
    // production: this line job + its whole makeup subtree
    for (const id of subtreeIds(rootId, childrenByParent)) {
      const cj: any = jobById.get(id)
      if (!cj) continue
      const cPackG = Number(cj.packSizeGrams) || 0
      row.milledKg += Number(cj.milledTotalKg) || 0
      row.sievedKg += sievedByJob.get(id) ?? 0
      row.codedKg += ((codedByJob.get(id) ?? 0) * cPackG) / 1000
      row.labeledKg += ((labeledByJob.get(id) ?? 0) * cPackG) / 1000
      row.codedUnits += codedByJob.get(id) ?? 0
      row.labeledUnits += labeledByJob.get(id) ?? 0
      row.packedKg += Number(cj.packedTotalKg) || 0
      row.shippedKg += ((shippedByJob.get(id) ?? 0) * cPackG) / 1000
    }
    byVariety.set(key, row)
    const soId = soByJob.get(rootId)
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
  }).sort({ dispatchTargetDate: 1 }).lean().then(r => withoutVoid(orgId, r))

  // gather jobs referenced by all lines AND their makeup children (createdJobIds), + sieved totals.
  // Lines carry target; the makeup subtree adds production so a line made up by child jobs shows
  // its true fill instead of just the original job's.
  const jobIds = [...new Set(pos.flatMap(po => [
    ...((po as any).lines ?? []).map((l: any) => l.jobId),
    ...((po as any).createdJobIds ?? []),
  ]).filter(Boolean).map(String))]
  const jobs = await ProductionJob.find({ _id: { $in: jobIds } })
    .select('targetUnits packSizeGrams milledTotalKg packedTotalKg parentJobId').lean()
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const childrenByParent = buildChildrenIndex(jobs)
  const subLots = await SubLot.find({ jobId: { $in: jobIds } }).select('jobId kg').lean()
  const sievedByJob = new Map<string, number>()
  for (const sl of subLots) {
    const k = String((sl as any).jobId)
    sievedByJob.set(k, (sievedByJob.get(k) ?? 0) + ((sl as any).kg ?? 0))
  }
  const shippedByJob = await shippedUnitsByJobMap(orgId, jobIds)
  const codedByJob = await packTallyByJob(orgId, jobIds, 'packer_code_all_pouches')
  const labeledByJob = await packTallyByJob(orgId, jobIds, 'packer_apply_labels')

  const cards: OrderCard[] = []
  for (const po of pos) {
    const dd: Date | null = (po as any).dispatchTargetDate ?? null
    let requiredUnits = 0, shippedUnits = 0
    const lines: OrderLine[] = ((po as any).lines ?? []).map((l: any) => {
      const rootId = l.jobId ? String(l.jobId) : null
      const job = rootId ? jobById.get(rootId) : undefined
      const packG = Number(l.packSizeGrams ?? (job as any)?.packSizeGrams ?? 0)
      const reqUnits = Number(l.qty ?? 0)
      // roll production over the line job + its makeup subtree; target stays the line's demand
      const fill = computeJobFillKg(
        { targetUnits: reqUnits, packSizeGrams: packG, milledTotalKg: 0, packedTotalKg: 0 },
        0, 0,
      )
      let shipUnits = 0, codedUnits = 0, labeledUnits = 0
      if (rootId) for (const id of subtreeIds(rootId, childrenByParent)) {
        const cj: any = jobById.get(id)
        if (!cj) continue
        const cPackG = Number(cj.packSizeGrams) || packG
        fill.milledKg += Number(cj.milledTotalKg) || 0
        fill.sievedKg += sievedByJob.get(id) ?? 0
        fill.codedKg += ((codedByJob.get(id) ?? 0) * cPackG) / 1000
        fill.labeledKg += ((labeledByJob.get(id) ?? 0) * cPackG) / 1000
        codedUnits += codedByJob.get(id) ?? 0
        labeledUnits += labeledByJob.get(id) ?? 0
        fill.packedKg += Number(cj.packedTotalKg) || 0
        const su = shippedByJob.get(id) ?? 0
        fill.shippedKg += (su * cPackG) / 1000
        shipUnits += su
      }
      requiredUnits += reqUnits
      shippedUnits += shipUnits
      return { product: skuName(l.productLabel, l.clientSku, Number(l.packSizeGrams ?? 0)), ...fill, targetUnits: reqUnits, codedUnits, labeledUnits }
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
      id: String((po as any)._id),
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
