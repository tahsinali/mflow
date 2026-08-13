import crypto from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import PackTally from '../models/PackTally'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import { buildChildrenIndex, subtreeIds } from './productionProgressDb'
import { skuName, soCode } from './productionProgress'
import { startOfTodayIST } from './poExpiry'

// The Demand Dashboard shows every sales order (PoDraft run) with a short LLM-written narrative of how
// its fulfilment actually turned out — ordered vs delivered (units + kg), the effective delivered %,
// cancelled SKUs, and cancelled/spawned makeup child-jobs. Numbers are computed deterministically here
// (never left to the model); the LLM only phrases the assembled facts. Summaries cache on the PoDraft
// keyed by a signature of those facts, so they regenerate only when the underlying picture changes.

// Sales-order states worth showing: an in-review/live order (review, created) or a closed one
// (completed = all dispatched, expired = lapsed/short-closed). `buffering` isn't a real SO yet and
// `discarded` was thrown away — both excluded. (Grouped into OPEN_STATUSES / CLOSED_STATUSES below,
// since closed orders are scope-bounded by age while open ones are always shown.)

export interface DemandLine {
  sku: string
  orderedUnits: number
  orderedKg: number
  // Packing-funnel progress (pouches given a batch code, packets fully packed) rolled over the line's
  // makeup subtree — the in-flight production signal for an order that hasn't shipped in full yet.
  codedUnits: number
  packedUnits: number
  deliveredUnits: number
  deliveredKg: number
  fillPct: number
  jobStatus: string | null   // the line's root job status (null = no job created yet)
  cancelled: boolean          // line was cancelled/expired with nothing delivered
}

export interface DemandMakeupChild {
  shortId: string | null
  targetUnits: number
  status: string
}

export interface DemandFacts {
  id: string
  soCode: string          // the app's Sales-Order short code (client initials + month + day), the primary id
  poNumbers: string[]     // the component customer PO number(s) this SO run was built from
  clientName: string | null
  status: string
  closeReason: 'all_dispatched' | 'expired' | null
  // Temporal framing so the narrative uses the right tense: a closed order (dispatched/short-closed) reads
  // in the past; an OPEN order still due today/future is in-progress and must NOT read as a done deal / miss.
  closed: boolean
  dueStatus: 'past' | 'today' | 'future' | 'undated'
  dispatchTargetDate: string | null
  orderedUnits: number
  orderedKg: number
  // SO-level packing-funnel totals (sum of the line figures) — batch codes applied, packets packed.
  codedUnits: number
  packedUnits: number
  deliveredUnits: number
  deliveredKg: number
  deliveredPct: number
  lines: DemandLine[]
  makeupChildren: DemandMakeupChild[]
}

export interface DemandRow extends DemandFacts {
  summary: string | null       // cached LLM prose, null if never generated
  summaryStale: boolean         // cached summary is for an older set of facts
}

const round1 = (n: number) => Math.round(n * 10) / 10
const istDay = (d?: Date | null) => (d ? new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10) : null)

// Dispatched units per job across every DISPATCHED_STATUS challan (dispatched / reconciled / discrepancy —
// a GRN'd shipment must still count). Keyed by the challan line's jobId; a makeup child's dispatches are
// rolled onto the original line by the caller via the subtree walk.
async function shippedUnitsByJob(orgId: string, jobIds: any[]): Promise<Map<string, number>> {
  if (!jobIds.length) return new Map()
  const chs = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, 'lines.jobId': { $in: jobIds } })
    .select('lines').lean()
  const m = new Map<string, number>()
  for (const ch of chs) for (const l of (((ch as any).lines ?? []) as any[])) {
    if (!l.jobId) continue
    const k = String(l.jobId)
    m.set(k, (m.get(k) ?? 0) + (Number(l.dispatchedUnits) || 0))
  }
  return m
}

// Units logged per job for one pack stage (batch-code / fill-seal-carton), summed across its tallies.
// Same shape as shippedUnitsByJob so the caller rolls it over each line's makeup subtree identically.
async function packTallyUnitsByJob(orgId: string, jobIds: any[], taskType: string): Promise<Map<string, number>> {
  if (!jobIds.length) return new Map()
  const rows = await PackTally.find({ orgId, jobId: { $in: jobIds }, taskType }).select('jobId count').lean()
  const m = new Map<string, number>()
  for (const r of rows as any[]) { const k = String(r.jobId); m.set(k, (m.get(k) ?? 0) + (Number(r.count) || 0)) }
  return m
}

// Scope: OPEN orders (in review / in production) are always shown; CLOSED ones (delivered / short-closed)
// only when their dispatch target falls within `closedWithinDays` of now — keeps the list from growing
// without bound as history accumulates. Pass null to include all closed orders regardless of age.
export interface DemandScope { closedWithinDays: number | null }
const OPEN_STATUSES = ['review', 'created']
const CLOSED_STATUSES = ['expired', 'completed']

// Assemble the deterministic per-SO fulfilment facts. One row per PoDraft run. Ordered comes from the
// run's determined production lines (which carry the target job); delivered rolls each line job's whole
// makeup subtree so a made-up line reads by its true shipped total, not just the original job's.
export async function buildDemandFacts(orgId: string, now: Date = new Date(), scope: DemandScope = { closedWithinDays: 90 }): Promise<{ facts: DemandFacts[]; drafts: Map<string, any> }> {
  const closedFilter: Record<string, unknown> = { status: { $in: CLOSED_STATUSES } }
  if (scope.closedWithinDays != null) closedFilter.dispatchTargetDate = { $gte: new Date(now.getTime() - scope.closedWithinDays * 864e5) }
  // `as any` on the filter only: the $or of two differently-shaped status filters defeats mongoose's
  // strict FilterQuery inference, but PoDraft.find still returns hydrated docs (the .get(...) path below).
  const pos = await PoDraft.find({ orgId, $or: [{ status: { $in: OPEN_STATUSES } }, closedFilter] } as any).sort({ dispatchTargetDate: -1 })

  // All jobs referenced across every run's lines AND their makeup children (createdJobIds) — one query.
  const jobIds = [...new Set(pos.flatMap(po => [
    ...((po.get('lines') as any[]) ?? []).map((l: any) => l.jobId),
    ...((po.get('createdJobIds') as any[]) ?? []),
  ]).filter(Boolean).map(String))]
  const jobs = jobIds.length
    ? await ProductionJob.find({ _id: { $in: jobIds } })
        .select('shortId status targetUnits packSizeGrams parentJobId grainVariety clientSku').lean()
    : []
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const childrenByParent = buildChildrenIndex(jobs as any[])
  const shippedByJob = await shippedUnitsByJob(orgId, jobIds)
  const codedByJob = await packTallyUnitsByJob(orgId, jobIds, 'packer_code_all_pouches')
  const packedByJob = await packTallyUnitsByJob(orgId, jobIds, 'packer_box_and_carton')

  const facts: DemandFacts[] = []
  const drafts = new Map<string, any>()
  for (const po of pos) {
    drafts.set(String(po._id), po)
    const status = po.get('status') as string
    const closeReason = status === 'completed' ? 'all_dispatched' : status === 'expired' ? 'expired' : null
    const closed = status === 'completed' || status === 'expired'
    // Where the dispatch target sits relative to today (IST) — drives past vs in-progress language.
    const targetDate = po.get('dispatchTargetDate') as Date | null
    let dueStatus: 'past' | 'today' | 'future' | 'undated' = 'undated'
    if (targetDate) {
      const sot = startOfTodayIST(now).getTime()
      const tgt = startOfTodayIST(new Date(targetDate)).getTime()
      dueStatus = tgt < sot ? 'past' : tgt === sot ? 'today' : 'future'
    }

    const rootIds = new Set<string>()
    const lines: DemandLine[] = ((po.get('lines') as any[]) ?? []).map((l: any) => {
      const rootId = l.jobId ? String(l.jobId) : null
      if (rootId) rootIds.add(rootId)
      const job = rootId ? jobById.get(rootId) : undefined
      const packG = Number(l.packSizeGrams ?? (job as any)?.packSizeGrams ?? 0)
      const orderedUnits = Number(l.qty) || 0
      // Delivered + packing-funnel progress all roll the line job + its makeup subtree; the line's
      // demand (target) is counted once.
      let deliveredUnits = 0, codedUnits = 0, packedUnits = 0
      if (rootId) for (const id of subtreeIds(rootId, childrenByParent)) {
        deliveredUnits += shippedByJob.get(id) ?? 0
        codedUnits += codedByJob.get(id) ?? 0
        packedUnits += packedByJob.get(id) ?? 0
      }
      const jobStatus = (job as any)?.status ?? null
      return {
        sku: skuName(l.productLabel, l.clientSku, Number(l.packSizeGrams ?? 0)),
        orderedUnits,
        orderedKg: round1((orderedUnits * packG) / 1000),
        codedUnits,
        packedUnits,
        deliveredUnits,
        deliveredKg: round1((deliveredUnits * packG) / 1000),
        fillPct: orderedUnits > 0 ? Math.round((deliveredUnits / orderedUnits) * 100) : 0,
        jobStatus,
        cancelled: (jobStatus === 'cancelled' || jobStatus === 'expired') && deliveredUnits === 0,
      }
    })

    // Makeup children = jobs with a parentJobId among this run's jobs (createdJobIds holds them), that
    // are NOT themselves line roots. Their status (cancelled / superseded / dispatched / …) is the story.
    const makeupChildren: DemandMakeupChild[] = []
    for (const id of ((po.get('createdJobIds') as any[]) ?? []).map(String)) {
      if (rootIds.has(id)) continue
      const j = jobById.get(id)
      if (!j || !(j as any).parentJobId) continue
      makeupChildren.push({
        shortId: ((j as any).shortId as string | null) ?? null,
        targetUnits: Number((j as any).targetUnits) || 0,
        status: (j as any).status as string,
      })
    }

    const orderedUnits = lines.reduce((s, l) => s + l.orderedUnits, 0)
    const orderedKg = round1(lines.reduce((s, l) => s + l.orderedKg, 0))
    const codedUnits = lines.reduce((s, l) => s + l.codedUnits, 0)
    const packedUnits = lines.reduce((s, l) => s + l.packedUnits, 0)
    const deliveredUnits = lines.reduce((s, l) => s + l.deliveredUnits, 0)
    const deliveredKg = round1(lines.reduce((s, l) => s + l.deliveredKg, 0))

    const srcPos = (((po.get('sourcePos') as any[]) ?? []).map((s: any) => s.poNumber)).filter(Boolean).map(String)
    const poNumbers = srcPos.length ? [...new Set<string>(srcPos)] : (po.get('poNumber') ? [String(po.get('poNumber'))] : [])
    // The app's Sales-Order short code — same helper the Daily Review / order carousel use, so an SO reads
    // by the same id everywhere. Keyed off the dispatch target (falls back to created date if undated).
    const code = soCode((po.get('clientName') as string) ?? '', (targetDate as Date | null) ?? (po.get('createdAt') as Date))

    facts.push({
      id: String(po._id),
      soCode: code,
      poNumbers,
      clientName: (po.get('clientName') as string | null) ?? null,
      status, closeReason, closed, dueStatus,
      dispatchTargetDate: istDay(targetDate),
      orderedUnits, orderedKg, codedUnits, packedUnits, deliveredUnits, deliveredKg,
      deliveredPct: orderedUnits > 0 ? Math.round((deliveredUnits / orderedUnits) * 100) : 0,
      lines, makeupChildren,
    })
  }
  return { facts, drafts }
}

// A stable hash of the facts that drive the narrative. When any of these move, the cached summary is
// stale and gets regenerated; cosmetic fields (labels) are excluded so they don't force a re-run.
export function factSignature(f: DemandFacts): string {
  const norm = {
    s: f.status, o: f.orderedUnits, d: f.deliveredUnits, p: f.deliveredPct, due: f.dueStatus,
    c: f.codedUnits, pk: f.packedUnits,
    l: f.lines.map(l => [l.sku, l.orderedUnits, l.codedUnits, l.packedUnits, l.deliveredUnits, l.jobStatus]),
    m: f.makeupChildren.map(c => [c.shortId, c.targetUnits, c.status]),
  }
  return crypto.createHash('sha1').update(JSON.stringify(norm)).digest('hex')
}

// Deterministic one-liner used when the LLM is unavailable (no API key / error), so the dashboard is
// never blank. Plain, not pretty — the LLM prose is the intended surface.
function templateFallback(f: DemandFacts): string {
  const po = f.poNumbers[0] ?? 'PO'
  const cancelledLines = f.lines.filter(l => l.cancelled).length
  const cancelledKids = f.makeupChildren.filter(c => c.status === 'cancelled').length
  // Verb matches state: a closed order "delivered"; an open one (deadline not yet past) "shipped so far".
  const openInProgress = !f.closed && (f.dueStatus === 'future' || f.dueStatus === 'today')
  const verb = openInProgress ? 'shipped so far' : 'delivered'
  const bits = [`${po} — ordered ${f.orderedUnits} u (${f.orderedKg} kg); ${verb} ${f.deliveredUnits} u (${f.deliveredKg} kg) = ${f.deliveredPct}%.`]
  // For a still-open order, surface in-flight packing progress that dispatch hasn't caught up to yet.
  if (openInProgress && (f.codedUnits > f.deliveredUnits || f.packedUnits > f.deliveredUnits)) {
    bits.push(`${f.codedUnits} u batch-coded, ${f.packedUnits} u packed.`)
  }
  if (cancelledLines) bits.push(`${cancelledLines} line${cancelledLines > 1 ? 's' : ''} cancelled.`)
  if (cancelledKids) bits.push(`${cancelledKids} makeup job${cancelledKids > 1 ? 's' : ''} cancelled.`)
  return bits.join(' ')
}

const PROMPT_HEAD = `You are an operations analyst for a flour mill. In 1-3 short sentences of plain prose (no bullets, no markdown, no ₹/money), summarise this sales order's fulfilment.
Lead with the PO number, then the headline: how much was ordered vs delivered (give units and kg) and the effective delivered %. Call out cancelled SKUs/lines by name and cancelled makeup child-jobs by their short id (e.g. SH-16a). Be concrete with the numbers you're given; do not invent any.

TENSE — this is important, match the order's state so you never imply a still-open order is finished or missed:
- closed=true (status "completed" or "expired"): the order is done. Use past tense. If short of order, "short-closed at N%" is correct.
- closed=false and dueStatus "future" or "today": the order is STILL OPEN and its dispatch deadline has NOT passed. Use present/in-progress language — "has shipped N so far", "the balance is in production", "on track for its <date> target". Do NOT say it "went out", "missed", "fell short", or "short-closed"; undelivered units are simply not shipped YET.
- closed=false and dueStatus "past": open but the deadline has already passed — flag it as at risk / running late / still owed, not as a completed miss.

PRODUCTION PROGRESS — each SO and each line carries packing-funnel counts: codedUnits (pouches given a batch code) and packedUnits (packets fully filled/sealed/cartoned). For an OPEN order still being worked, add a short concrete note on where production stands (e.g. "1,200 pouches batch-coded and 1,150 packed, awaiting dispatch") — this is most useful when packedUnits exceeds the delivered/shipped figure, i.e. stock is packed and waiting to ship. Omit these counts for a CLOSED order unless they explain a shortfall. Never present coded/packed as delivered — they are production stages, not dispatch.

Return ONLY the summary text.
FACTS:
`

// Generate (or reuse) the LLM narrative for one SO. Reuses the cached summary when its factSignature
// still matches; otherwise calls the model, caches on the PoDraft, and returns fresh prose. Degrades
// to the deterministic template on any LLM/parse error or when no API key is set. Never throws.
export async function summarizeDemand(draft: any, facts: DemandFacts, now: Date = new Date(), force = false): Promise<string> {
  const sig = factSignature(facts)
  const cached = draft.get('demandSummary')
  if (!force && cached && cached.factSignature === sig && cached.text) return cached.text as string

  let text = templateFallback(facts)
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (apiKey) {
    try {
      const client = new Anthropic({ apiKey })
      const resp = await client.messages.create({
        model: 'claude-haiku-4-5', max_tokens: 400,
        messages: [{ role: 'user', content: PROMPT_HEAD + JSON.stringify(facts) }],
      })
      const out = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('').trim()
      if (out) text = out.slice(0, 600)
    } catch (e) {
      console.error('[demand summary] LLM failed, using template', e)
    }
  }
  draft.set('demandSummary', { generatedAt: now, factSignature: sig, text })
  await draft.save()
  return text
}

// Dashboard payload — facts + whatever summary is CACHED (no LLM calls here, so the page paints
// instantly). Rows whose cached signature drifted are flagged stale; the client asks to (re)generate.
export async function buildDemandDashboard(orgId: string, now: Date = new Date(), scope: DemandScope = { closedWithinDays: 90 }): Promise<DemandRow[]> {
  const { facts, drafts } = await buildDemandFacts(orgId, now, scope)
  return facts.map(f => {
    const cached = drafts.get(f.id)?.get('demandSummary')
    const sig = factSignature(f)
    return {
      ...f,
      summary: (cached?.text as string | undefined) ?? null,
      summaryStale: !cached || cached.factSignature !== sig,
    }
  })
}

// Generate/refresh summaries for a set of SOs (missing or stale), with a small concurrency pool so a
// dashboard-load doesn't fire dozens of LLM calls at once. Returns id → fresh text.
export async function generateSummaries(orgId: string, poIds: string[], now: Date = new Date(), force = false): Promise<Record<string, string>> {
  // No scope bound here: the client passes explicit ids, so any requested SO (even an older closed one)
  // must resolve, not be filtered out by the dashboard's default window.
  const { facts, drafts } = await buildDemandFacts(orgId, now, { closedWithinDays: null })
  const factsById = new Map(facts.map(f => [f.id, f]))
  const targets = poIds.filter(id => factsById.has(id) && drafts.has(id))
  const out: Record<string, string> = {}
  const POOL = 4
  let i = 0
  async function worker() {
    while (i < targets.length) {
      const id = targets[i++]
      out[id] = await summarizeDemand(drafts.get(id), factsById.get(id)!, now, force)
    }
  }
  await Promise.all(Array.from({ length: Math.min(POOL, targets.length) }, worker))
  return out
}
