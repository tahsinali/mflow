import { withoutVoid } from './voidPos'
import crypto from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import PackTally from '../models/PackTally'
import Task from '../models/Task'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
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
  // Quality state of the line (rolled over its makeup subtree): 'held' = a job failed a quality gate
  // and is quarantined (qc_hold, blocks dispatch); 'pending' = packed and sitting on an open QC gate
  // awaiting sign-off; null = no quality block.
  qcStatus: 'held' | 'pending' | null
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
  clientGstin: string | null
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
  // Packing-completion score (0-100): unit-steps done ÷ unit-steps total over the three packing stages
  // (batch-code → pack → dispatch), across non-cancelled lines. Unlike deliveredPct (dispatch only),
  // this credits produced-but-not-yet-shipped work. Milling/sieving are excluded — those stages are no
  // longer attributable to a sales order.
  completionPct: number
  qcHeldLines: number      // # lines quarantined on a failed quality gate (dispatch-blocking)
  qcPendingLines: number   // # lines packed and awaiting QC sign-off
  // The client's own GRN acknowledgement, summed across this run's member PO(s) — distinct from
  // deliveredPct (what WE shipped). grnAcceptedUnits is the good-quality quantity the client actually
  // accepted (GrnReceipt parsedLines' receivedQty, same convention as challans.ts's grn-overview funnel);
  // grnDamagedUnits/grnRejectedUnits are recorded separately. grnFillRate is accepted ÷ ordered, null
  // until at least one GRN has come in for this run (no GRN yet ≠ 0% fill).
  grnAcceptedUnits: number
  grnDamagedUnits: number
  grnRejectedUnits: number
  grnFillRate: number | null
  lines: DemandLine[]
  makeupChildren: DemandMakeupChild[]
}

export interface DemandRow extends DemandFacts {
  summary: string | null       // cached LLM prose, null if never generated
  summaryStale: boolean         // cached summary is for an older set of facts
}

const round1 = (n: number) => Math.round(n * 10) / 10
const istDay = (d?: Date | null) => (d ? new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10) : null)

// Packing-completion score over the three packing stages every SKU shares: batch-code → pack → dispatch
// (milling/sieving excluded — no longer attributable to an SO). Each unit must clear all three, so total
// work = orderedUnits × 3 and done work = Σ units that reached each stage. Two guards keep it honest and
// in [0,100]: clamp each stage to the line target (over-packing / makeup rollup can't exceed 100%), and
// backfill each stage up to its downstream stage (a unit that shipped was necessarily packed & coded, so
// an under-recorded upstream count inherits the reliable downstream floor). Cancelled lines drop out —
// their units are no longer "to be dispatched". Returns 0 when there is no live demand to score.
const PACKING_STAGES = 3
function completionScore(lines: DemandLine[]): number {
  let done = 0, total = 0
  for (const l of lines) {
    if (l.cancelled || l.orderedUnits <= 0) continue
    const t = l.orderedUnits
    const d = Math.min(l.deliveredUnits, t)
    const p = Math.min(Math.max(l.packedUnits, d), t)
    const c = Math.min(Math.max(l.codedUnits, p), t)
    done += c + p + d
    total += t * PACKING_STAGES
  }
  return total > 0 ? Math.round((done / total) * 100) : 0
}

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

// The packing-line quality gates. New jobs fold these into the terminal Pack card, but in-flight jobs
// carry them as their own QM task; an OPEN one (ready/in_progress) means the job is packed and waiting
// on quality sign-off before it can ship.
const QC_GATE_TASK_TYPES = ['qm_qc_gate_2', 'qm_metal_detection']

// jobIds that have an open (ready/in_progress) QC gate task — i.e. sitting in the QC queue.
async function jobsAwaitingQc(orgId: string, jobIds: any[]): Promise<Set<string>> {
  if (!jobIds.length) return new Set()
  const rows = await Task.find({
    orgId, jobId: { $in: jobIds },
    taskType: { $in: QC_GATE_TASK_TYPES }, status: { $in: ['ready', 'in_progress'] },
  }).select('jobId').lean()
  return new Set(rows.map((r: any) => String(r.jobId)))
}

// A run's member PO number(s) — a multi-PO run's sourcePos, or the single legacy poNumber. Shared by the
// GRN pre-fetch below and the per-fact poNumbers field so both agree on what this run's POs are.
function poNumbersOf(po: any): string[] {
  const srcPos = (((po.get('sourcePos') as any[]) ?? []).map((s: any) => s.poNumber)).filter(Boolean).map(String)
  return srcPos.length ? [...new Set(srcPos)] : (po.get('poNumber') ? [String(po.get('poNumber'))] : [])
}

// Scope: OPEN orders (in review / in production) are always shown; CLOSED ones (delivered / short-closed)
// only when their dispatch target falls in the [closedFrom, closedTo) window — keeps the list from
// growing without bound as history accumulates. A null bound removes that side (both null = all closed).
export interface DemandScope { closedFrom: Date | null; closedTo: Date | null }
const OPEN_STATUSES = ['review', 'created']
const CLOSED_STATUSES = ['expired', 'completed']

// Assemble the deterministic per-SO fulfilment facts. One row per PoDraft run. Ordered comes from the
// run's determined production lines (which carry the target job); delivered rolls each line job's whole
// makeup subtree so a made-up line reads by its true shipped total, not just the original job's.
export async function buildDemandFacts(orgId: string, now: Date = new Date(), scope: DemandScope = { closedFrom: null, closedTo: null }): Promise<{ facts: DemandFacts[]; drafts: Map<string, any> }> {
  const closedFilter: Record<string, unknown> = { status: { $in: CLOSED_STATUSES } }
  if (scope.closedFrom || scope.closedTo) {
    const range: Record<string, Date> = {}
    if (scope.closedFrom) range.$gte = scope.closedFrom
    if (scope.closedTo) range.$lt = scope.closedTo
    closedFilter.dispatchTargetDate = range
  }
  // `as any` on the filter only: the $or of two differently-shaped status filters defeats mongoose's
  // strict FilterQuery inference, but PoDraft.find still returns hydrated docs (the .get(...) path below).
  const pos = await withoutVoid(orgId, await PoDraft.find({ orgId, $or: [{ status: { $in: OPEN_STATUSES } }, closedFilter] } as any).sort({ dispatchTargetDate: -1 }))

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
  const awaitingQc = await jobsAwaitingQc(orgId, jobIds)

  // GRN acknowledgement per member PO, scoped to only the POs actually in view (mirrors the light-then-
  // scoped pattern dispatchHistory.ts uses) — accepted/damaged/rejected units, keyed by (poNumber,
  // clientGstin) so a repeated PO number across clients doesn't cross-credit.
  const allPoNumbers = [...new Set(pos.flatMap(poNumbersOf))]
  const receipts = allPoNumbers.length
    ? await GrnReceipt.find({ orgId, poNumber: { $in: allPoNumbers } }).select('poNumber clientGstin grns.parsedLines').lean()
    : []
  const grnByPo = new Map<string, { accepted: number; damaged: number; rejected: number }>()
  for (const r of receipts as any[]) {
    const k = `${r.poNumber}|||${r.clientGstin}`
    const agg = grnByPo.get(k) ?? { accepted: 0, damaged: 0, rejected: 0 }
    for (const g of (r.grns as any[] ?? [])) for (const l of (g.parsedLines as any[] ?? [])) {
      agg.accepted += Number(l.receivedQty) || 0
      agg.damaged += Number(l.damagedQty) || 0
      agg.rejected += Number(l.rejectedQty) || 0
    }
    grnByPo.set(k, agg)
  }
  // A PO number should belong to exactly one draft, but a stray duplicate upload can leave a second,
  // never-produced draft claiming the same poNumber (e.g. a PO already folded into a combined run gets
  // re-uploaded alone and the leftover is never discarded). GRN acknowledgement is a PO-level fact, not a
  // draft-level one — without an owner pick, BOTH drafts would show the same GRN, including the orphan
  // that shipped nothing (a "0 delivered, 100% accepted" contradiction). Ownership: closed (completed/
  // expired) beats open; among opens, one with at least one job actually linked beats one with none.
  const poOwner = new Map<string, string>()
  const poOwnerRank = new Map<string, number>()
  for (const po of pos) {
    const gstin = po.get('clientGstin') as string | null
    if (!gstin) continue
    const status = po.get('status') as string
    const hasJobs = ((po.get('lines') as any[]) ?? []).some((l: any) => l.jobId)
    const rank = (status === 'completed' || status === 'expired') ? 2 : hasJobs ? 1 : 0
    for (const p of poNumbersOf(po)) {
      const k = `${p}|||${gstin}`
      if (rank > (poOwnerRank.get(k) ?? -1)) { poOwnerRank.set(k, rank); poOwner.set(k, String(po._id)) }
    }
  }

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
      // demand (target) is counted once. Quality state also rolls the subtree: a held/awaiting-QC child
      // makes the whole line held/pending.
      let deliveredUnits = 0, codedUnits = 0, packedUnits = 0, qcHold = false, qcPending = false
      if (rootId) for (const id of subtreeIds(rootId, childrenByParent)) {
        deliveredUnits += shippedByJob.get(id) ?? 0
        codedUnits += codedByJob.get(id) ?? 0
        packedUnits += packedByJob.get(id) ?? 0
        if ((jobById.get(id) as any)?.status === 'qc_hold') qcHold = true
        if (awaitingQc.has(id)) qcPending = true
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
        // Held (failed gate) outranks pending (awaiting sign-off) when both appear in the subtree.
        qcStatus: qcHold ? 'held' as const : qcPending ? 'pending' as const : null,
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

    const poNumbers = poNumbersOf(po)
    const clientGstin = (po.get('clientGstin') as string | null) ?? null
    const thisId = String(po._id)
    let grnAcceptedUnits = 0, grnDamagedUnits = 0, grnRejectedUnits = 0
    if (clientGstin) for (const p of poNumbers) {
      const k = `${p}|||${clientGstin}`
      if (poOwner.get(k) !== thisId) continue   // a duplicate/orphan draft for this PO — not the owner, no credit
      const agg = grnByPo.get(k)
      if (agg) { grnAcceptedUnits += agg.accepted; grnDamagedUnits += agg.damaged; grnRejectedUnits += agg.rejected }
    }
    const grnReceivedTotal = grnAcceptedUnits + grnDamagedUnits + grnRejectedUnits
    // The app's Sales-Order short code — same helper the Daily Review / order carousel use, so an SO reads
    // by the same id everywhere. Keyed off the dispatch target (falls back to created date if undated).
    const code = soCode((po.get('clientName') as string) ?? '', (targetDate as Date | null) ?? (po.get('createdAt') as Date))

    facts.push({
      id: String(po._id),
      soCode: code,
      poNumbers,
      clientName: (po.get('clientName') as string | null) ?? null,
      clientGstin,
      status, closeReason, closed, dueStatus,
      dispatchTargetDate: istDay(targetDate),
      orderedUnits, orderedKg, codedUnits, packedUnits, deliveredUnits, deliveredKg,
      deliveredPct: orderedUnits > 0 ? Math.round((deliveredUnits / orderedUnits) * 100) : 0,
      completionPct: completionScore(lines),
      qcHeldLines: lines.filter(l => l.qcStatus === 'held').length,
      qcPendingLines: lines.filter(l => l.qcStatus === 'pending').length,
      grnAcceptedUnits, grnDamagedUnits, grnRejectedUnits,
      grnFillRate: grnReceivedTotal > 0 && orderedUnits > 0 ? Math.round((grnAcceptedUnits / orderedUnits) * 100) : null,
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
    c: f.codedUnits, pk: f.packedUnits, comp: f.completionPct, qh: f.qcHeldLines, qp: f.qcPendingLines,
    ga: f.grnAcceptedUnits, gd: f.grnDamagedUnits, gr: f.grnRejectedUnits,
    l: f.lines.map(l => [l.sku, l.orderedUnits, l.codedUnits, l.packedUnits, l.deliveredUnits, l.jobStatus, l.qcStatus]),
    m: f.makeupChildren.map(c => [c.shortId, c.targetUnits, c.status]),
  }
  return crypto.createHash('sha1').update(JSON.stringify(norm)).digest('hex')
}

// Deterministic bullet list used when the LLM is unavailable (no API key / error), so the dashboard is
// never blank. Plain, not pretty — the LLM prose is the intended surface. Format matches the LLM output:
// one bullet per line, each prefixed "- " (the frontend splits on newlines and renders a list).
function templateFallback(f: DemandFacts): string {
  const po = f.poNumbers[0] ?? 'PO'
  const cancelledLines = f.lines.filter(l => l.cancelled).length
  const cancelledKids = f.makeupChildren.filter(c => c.status === 'cancelled').length
  // Verb matches state: a closed order "delivered"; an open one (deadline not yet past) "shipped so far".
  const openInProgress = !f.closed && (f.dueStatus === 'future' || f.dueStatus === 'today')
  const verb = openInProgress ? 'shipped so far' : 'delivered'
  const bullets: string[] = [`${po}: ordered ${f.orderedUnits} u (${f.orderedKg} kg); ${verb} ${f.deliveredUnits} u (${f.deliveredKg} kg) = ${f.deliveredPct}%.`]
  if (!f.closed) bullets.push(`Packing ${f.completionPct}% complete (batch-code → pack → dispatch).`)
  // For a still-open order, surface in-flight packing progress that dispatch hasn't caught up to yet.
  if (openInProgress && (f.codedUnits > f.deliveredUnits || f.packedUnits > f.deliveredUnits)) {
    bullets.push(`${f.codedUnits} u batch-coded, ${f.packedUnits} u packed — ahead of dispatch.`)
  }
  if (f.grnFillRate != null) {
    const badQty = f.grnDamagedUnits + f.grnRejectedUnits
    bullets.push(`GRN fill rate ${f.grnFillRate}% — ${f.grnAcceptedUnits} u accepted${badQty ? `, ${badQty} u rejected/damaged` : ''} of ${f.orderedUnits} u ordered.`)
  }
  if (f.qcHeldLines) bullets.push(`${f.qcHeldLines} line${f.qcHeldLines > 1 ? 's' : ''} on QC hold — blocking dispatch.`)
  if (f.qcPendingLines) bullets.push(`${f.qcPendingLines} line${f.qcPendingLines > 1 ? 's' : ''} awaiting QC sign-off.`)
  if (cancelledLines) bullets.push(`${cancelledLines} line${cancelledLines > 1 ? 's' : ''} cancelled.`)
  if (cancelledKids) bullets.push(`${cancelledKids} makeup job${cancelledKids > 1 ? 's' : ''} cancelled.`)
  return bullets.map(b => `- ${b}`).join('\n')
}

const PROMPT_HEAD = `You are an operations analyst for a flour mill. Summarise this sales order's fulfilment as 2-6 short bullet points. Output ONLY the bullets: each on its own line, starting with "- ", one clause each, no headers, no markdown bold, no ₹/money. Be concrete with the numbers you're given; never invent any.

Cover, in order, only the bullets that apply:
1. Headline (always): lead with the PO number — ordered vs delivered in units and kg, and the effective delivered %.
2. Packing completion (open orders): completionPct is how far the order is through the three packing stages (batch-code → pack → dispatch), crediting produced-but-not-yet-shipped work — e.g. "Packing 78% complete". Do not conflate this with the delivered %.
3. Production progress (open orders, when useful): codedUnits (pouches batch-coded) and packedUnits (packets filled/sealed/cartoned); most worth noting when packedUnits exceeds delivered, i.e. stock is packed and waiting to ship. Never present coded/packed as delivered — they are production stages, not dispatch.
4. GRN fill rate (when grnFillRate is not null): this is the CLIENT's own GRN acknowledgement — grnAcceptedUnits ÷ orderedUnits — a stricter, client-confirmed measure of fulfilment, distinct from delivered % (which only says what WE shipped). Always mention it by name ("GRN fill rate") with its percentage. If grnDamagedUnits or grnRejectedUnits is non-zero, call out that quantity too (e.g. "GRN fill rate 92% — 8 u rejected/damaged on receipt"). Say nothing about GRN when grnFillRate is null (no GRN back yet) — do not imply 0%.
5. Quality (when present): qcHeldLines = lines quarantined on a failed quality gate — call these out as blocking dispatch; qcPendingLines = lines packed and awaiting QC sign-off. Name the affected SKUs from the lines (line.qcStatus is 'held' or 'pending').
6. Exceptions (when present): cancelled SKUs/lines by name, and cancelled makeup child-jobs by short id (e.g. SH-16a).

TENSE — match the order's state so you never imply a still-open order is finished or missed:
- closed=true (status "completed" or "expired"): the order is done. Past tense. If short of order, "short-closed at N%" is correct.
- closed=false and dueStatus "future"/"today": STILL OPEN, deadline NOT passed. Present/in-progress language — "shipped N so far", "balance in production", "on track for its <date> target". Do NOT say it "went out", "missed", "fell short", or "short-closed"; undelivered units are simply not shipped YET.
- closed=false and dueStatus "past": open but deadline already passed — flag as at risk / running late / still owed, not a completed miss.

Return ONLY the bullet lines.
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
        model: 'claude-haiku-4-5', max_tokens: 500,
        messages: [{ role: 'user', content: PROMPT_HEAD + JSON.stringify(facts) }],
      })
      const out = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('').trim()
      if (out) text = out.slice(0, 900)
    } catch (e) {
      console.error('[demand summary] LLM failed, using template', e)
    }
  }
  // Write only the summary: the draft here may be trimmed in memory by withoutVoid (a cancelled PO left out), and a
  // whole-document save would write that trim back over the real PO.
  const summary = { generatedAt: now, factSignature: sig, text }
  draft.set('demandSummary', summary)
  await PoDraft.updateOne({ _id: draft._id, orgId: draft.get('orgId') }, { $set: { demandSummary: summary } })
  return text
}

// Dashboard payload — facts + whatever summary is CACHED (no LLM calls here, so the page paints
// instantly). Rows whose cached signature drifted are flagged stale; the client asks to (re)generate.
export async function buildDemandDashboard(orgId: string, now: Date = new Date(), scope: DemandScope = { closedFrom: null, closedTo: null }): Promise<DemandRow[]> {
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
  const { facts, drafts } = await buildDemandFacts(orgId, now, { closedFrom: null, closedTo: null })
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
