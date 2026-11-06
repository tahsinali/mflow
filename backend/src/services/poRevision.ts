import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import { aggregatePoLines, allocationsForSku, determineLines, rawLine, type SourcePo } from './poRun'
import { cancelJobWithCleanup } from './makeup'
import { dueDateFromParsed, isRush, MAX_AUTO_EXTENSION_DAYS, targetAfterExtension } from './poDates'
import { hasFixedPoDate } from './clientPoDates'
import { propagateDispatchDate } from './poAggregator'
import { expectedMinutesFor, loadDurationOverrides, taskVolume } from './durations'
import { emitFlag } from './flags'
import { flagPoPriceMismatches } from './priceDiscrepancies'

// Applying a CLIENT PO REVISION (an "amendment"/"revised" PO carrying a PO number MFlow already holds).
// Before this existed the inbound pipeline skipped every repeat PO number as a duplicate, so a revision
// was indistinguishable from a pointless re-forward — which is how an un-noticed amendment (216 → 469
// units) left an order short by 253 pouches with nothing anywhere saying why.
//
// The thing to understand: a job does NOT reference its PO's contents, it COPIED them at creation
// (jobs are no longer created, since 2026-10-18; older runs still have them) — qty in kg, targetUnits, unitSellPrice, hsn, gstRate — and each task
// copies the number AGAIN as its `volume`. So there is no pointer to re-aim: applying a revision means
// WRITING the new numbers onto the run, its jobs, and their still-open tasks.
//
// What is safe to write, and what isn't, is decided by one question — has anything shipped? A dispatched
// challan or a close-out snapshot means an invoice exists against these numbers, and rewriting the order
// underneath it would leave the invoice disagreeing with the order the customer's GRN matches. That case
// REFUSES (and pages), because the fix is a credit note or a short-close, not a data edit.
//
// Everything else is written automatically: quantities on `review`/`buffering` drafts (no jobs yet),
// and on `created` runs the job targets + open-task volumes, a job spawned for a newly-added SKU, a job
// cancelled for a dropped one. Two things that cannot be fixed by writing are FLAGGED instead:
// over-production (already packed more than the revision now orders) and a stale price (FG lots and
// challan lines re-snapshot `unitSellPrice`, so a price move does NOT reach what is already cartoned).

export interface RawPoLine {
  clientSku: string; description?: string; qty: number
  unitPrice?: number | null; hsn?: string; gstRate?: number | null
}

const PRICE_EPSILON = 0.01          // a paisa — matches priceDiscrepancies.PRICE_MATCH_TOLERANCE
const r2 = (n: number) => Math.round(n * 100) / 100
const num = (v: unknown) => Number(v) || 0
const asPrice = (v: unknown): number | null => (v == null || v === '' ? null : r2(Number(v)))
const dayOf = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null)

export interface LineDelta {
  clientSku: string; description?: string
  oldQty: number | null; newQty: number | null      // null = absent on that side (added / removed)
  oldPrice: number | null; newPrice: number | null
  qtyChanged: boolean; priceChanged: boolean
}

export interface PoLineDiff { changed: LineDelta[]; added: LineDelta[]; removed: LineDelta[] }

// A member PO may list one SKU on several lines; the run aggregates by SKU, so the diff must too.
// Price/description are taken from the first line that states one (a repeat line rarely re-prints them).
function sumBySku(lines: RawPoLine[] | undefined): Map<string, { qty: number; price: number | null; description?: string; gstRate: number | null }> {
  const out = new Map<string, { qty: number; price: number | null; description?: string; gstRate: number | null }>()
  for (const l of lines ?? []) {
    if (!l?.clientSku) continue
    const prev = out.get(l.clientSku)
    if (prev) {
      prev.qty += num(l.qty)
      prev.price = prev.price ?? asPrice(l.unitPrice)
      prev.description = prev.description ?? l.description
      prev.gstRate = prev.gstRate ?? (l.gstRate ?? null)
    } else {
      out.set(l.clientSku, { qty: num(l.qty), price: asPrice(l.unitPrice), description: l.description, gstRate: l.gstRate ?? null })
    }
  }
  return out
}

// The same unit price read once without GST and once with it (Hyperpure re-sends: ₹68.57 vs ₹72.00 at
// 5%) is one price, not a revision. Allows a couple of paise for the PDF's own rounding.
const GST_ROUNDING = 0.02
export function isGstOnlyDifference(a: number, b: number, gstRate: number | null | undefined): boolean {
  if (!gstRate || gstRate <= 0) return false
  const f = 1 + gstRate / 100
  return Math.abs(a * f - b) <= GST_ROUNDING || Math.abs(b * f - a) <= GST_ROUNDING
}

/**
 * What a revised PO changes against the version MFlow holds, per SKU. A null incoming price is
 * "not printed on this document", NOT "price removed" — a parse gap must never read as a price change.
 */
export function diffPoLines(stored: RawPoLine[], incoming: RawPoLine[]): PoLineDiff {
  const was = sumBySku(stored), now = sumBySku(incoming)
  const diff: PoLineDiff = { changed: [], added: [], removed: [] }

  for (const [clientSku, n] of now) {
    const w = was.get(clientSku)
    if (!w) {
      diff.added.push({
        clientSku, description: n.description, oldQty: null, newQty: n.qty,
        oldPrice: null, newPrice: n.price, qtyChanged: true, priceChanged: false,
      })
      continue
    }
    const qtyChanged = w.qty !== n.qty
    const priceChanged = n.price != null && w.price != null && Math.abs(n.price - w.price) >= PRICE_EPSILON
      // Only the rate we already hold, and only when the new document states the same one — a re-sent
      // PDF must not get to pick the rate that hides its own price change.
      && !(w.gstRate != null && (n.gstRate == null || n.gstRate === w.gstRate) && isGstOnlyDifference(w.price, n.price, w.gstRate))
    if (qtyChanged || priceChanged) {
      diff.changed.push({
        clientSku, description: n.description ?? w.description,
        oldQty: w.qty, newQty: n.qty, oldPrice: w.price, newPrice: n.price, qtyChanged, priceChanged,
      })
    }
  }
  for (const [clientSku, w] of was) {
    if (now.has(clientSku)) continue
    diff.removed.push({
      clientSku, description: w.description, oldQty: w.qty, newQty: null,
      oldPrice: w.price, newPrice: null, qtyChanged: true, priceChanged: false,
    })
  }
  return diff
}

export function hasLineChanges(d: PoLineDiff): boolean {
  return d.changed.length > 0 || d.added.length > 0 || d.removed.length > 0
}

export interface DateDelta {
  oldDispatch: Date | null; newDispatch: Date | null
  oldExpiry: Date | null; newExpiry: Date | null
  dispatchMoved: boolean; expiryMoved: boolean
  changed: boolean
}

// A date the revision doesn't print is a parse gap, not a cleared date — same rule as a missing price.
export function diffPoDates(
  oldDispatch: Date | null | undefined, oldExpiry: Date | null | undefined,
  newDispatch: Date | null | undefined, newExpiry: Date | null | undefined,
): DateDelta {
  const dispatchMoved = !!newDispatch && dayOf(newDispatch) !== dayOf(oldDispatch)
  const expiryMoved = !!newExpiry && dayOf(newExpiry) !== dayOf(oldExpiry)
  return {
    oldDispatch: oldDispatch ?? null, newDispatch: newDispatch ?? null,
    oldExpiry: oldExpiry ?? null, newExpiry: newExpiry ?? null,
    dispatchMoved, expiryMoved,
    changed: dispatchMoved || expiryMoved,
  }
}

// Human lines for the operator email — the delta IS the message, so it reads as "what changed", never
// "something changed, go look".
export function summarizeLineDiff(d: PoLineDiff): string[] {
  const out: string[] = []
  for (const c of d.changed) {
    const label = c.description ? `${c.description} (${c.clientSku})` : c.clientSku
    const bits: string[] = []
    if (c.qtyChanged) bits.push(`${c.oldQty} → ${c.newQty} units`)
    if (c.priceChanged) bits.push(`₹${c.oldPrice} → ₹${c.newPrice} per unit`)
    out.push(`• ${label}: ${bits.join(', ')}`)
  }
  for (const a of d.added) out.push(`• ADDED ${a.description ? `${a.description} (${a.clientSku})` : a.clientSku}: ${a.newQty} units`)
  for (const r of d.removed) out.push(`• REMOVED ${r.description ? `${r.description} (${r.clientSku})` : r.clientSku} (was ${r.oldQty} units)`)
  return out
}

// One-liner stored on the archived revision, so the audit row is readable without re-diffing.
export function diffSummaryLine(d: PoLineDiff, dates?: DateDelta): string {
  const parts = [
    ...d.changed.map(c => `${c.clientSku} ${c.oldQty}→${c.newQty}`),
    ...d.added.map(a => `+${a.clientSku} ${a.newQty}`),
    ...d.removed.map(r => `−${r.clientSku} (was ${r.oldQty})`),
  ]
  if (dates?.changed) parts.push('dates moved')
  return parts.join('; ') || 'no line changes'
}

// The INTENT signal: the client's covering note (or subject) calling this an amendment. Deliberately
// narrow — it decides whether MFlow writes to a live order on its own. The SUBSTANCE signal is the diff
// above; a keyword with an identical line-set changes nothing, and a diff with no keyword is reported to
// a human rather than applied (that is the forwarded-amended-PDF case, which must not pass silently).
export const REVISION_RE = /\b(?:amend(?:ed|ing|ment|ments)?|revis(?:e|ed|ion|ions)|supersed(?:e|ed|es))\b/i

export function mentionsRevision(...texts: (string | null | undefined)[]): boolean {
  return texts.some(t => REVISION_RE.test(String(t ?? '')))
}

// --- apply ---------------------------------------------------------------------------------------

export interface RevisedPo {
  poNumber: string
  clientGstin?: string
  lines: RawPoLine[]
  dispatchDate: Date | null      // already parsed by the caller (poDates.parseDispatchTarget)
  expiryDate: Date | null
  // The revised PDF's addresses. Absent/null = it printed none, so the member keeps what it had.
  deliveryAddress?: string | null
  billingAddress?: string | null
  fileUrl?: string | null         // the revised PDF in Storage; absent = the member keeps its file
}

export type HeldReason = 'unconfirmed_sku' | 'job_missing' | 'job_dispatched' | 'job_not_cancellable'
export interface HeldItem { clientSku: string; reason: HeldReason; detail?: string }

export interface RevisionApplied {
  ok: true
  mode: 'draft' | 'jobs'                 // 'draft' = no jobs existed yet; 'jobs' = live run rewritten
  lineDiff: PoLineDiff
  dateDiff: DateDelta
  datesApplied: boolean                  // true only on a `buffering` run (machine-owned dates)
  jobsUpdated: number
  jobsCreated: number
  jobsCancelled: number
  overproduced: { clientSku: string; packedUnits: number; newTarget: number }[]
  stalePriceSkus: string[]               // price moved AFTER an FG lot / challan line stamped the old one
  held: HeldItem[]                       // what it could not do on its own
}

export type RevisionRefusalReason = 'no_changes' | 'run_not_revisable' | 'dispatch_history'
export interface RevisionRefused {
  ok: false; reason: RevisionRefusalReason; lineDiff: PoLineDiff; dateDiff: DateDelta
}
export type ApplyRevisionResult = RevisionApplied | RevisionRefused

const plain = (v: any) => (v?.toObject ? v.toObject() : v)

// Has ANY member PO of this run already shipped + been invoiced? Scoped to the whole run, not just the
// revised member, because a run's jobs are produced from the aggregate — if one member shipped, the
// jobs the revision wants to rewrite are the ones that shipped. Mirrors the DELETE /po/:id guard.
export async function hasDispatchHistory(orgId: string, poNumbers: string[]): Promise<boolean> {
  const nums = poNumbers.filter(Boolean)
  if (!nums.length) return false
  const [challan, closeout] = await Promise.all([
    Challan.exists({ orgId, poNumbers: { $in: nums }, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }),
    PoCloseout.exists({ orgId, poNumber: { $in: nums } }),
  ])
  return !!(challan || closeout)
}

// A still-open task's `volume` is a COPY of the job's number taken at creation (taskEngine), and it
// drives the expected-minutes benchmark the floor is measured against. Rewrite it for every task that
// has not finished; a `done` task keeps its historical volume so productivity history stays truthful.
async function retargetOpenTasks(orgId: string, job: any): Promise<number> {
  const overrides = await loadDurationOverrides(orgId)
  const tasks = await Task.find({
    orgId, jobId: job._id, status: { $in: ['locked', 'ready', 'blocked', 'in_progress'] },
  })
  for (const t of tasks) {
    const taskType = t.get('taskType') as string
    const vol = taskVolume(taskType, { qty: num(job.get('qty')), targetUnits: num(job.get('targetUnits')) })
    t.set({
      volume: vol,
      expectedMinutes: expectedMinutesFor(taskType, vol, overrides, t.get('fillMethod') as any),
    })
    await t.save()
  }
  return tasks.length
}

// Locate the member PO a repeat PO number refers to inside a run, with its stored raw lines. Shared
// with the inbound caller so the "is this actually different?" pre-check and the apply agree on which
// version they are comparing against.
export function findMember(draft: any, poNumber: string): { idx: number; legacy: boolean; lines: RawPoLine[]; dispatchDate: Date | null; expiryDate: Date | null } {
  const members: any[] = ((draft.get('sourcePos') as any[]) ?? []).map(plain)
  const legacy = !members.length
  const idx = members.findIndex(m => m.poNumber === poNumber)
  const lines = (
    idx >= 0 ? (members[idx].lines ?? [])
    : legacy ? ((draft.get('lines') as any[]) ?? [])
    : []
  ).map(plain).map(rawLine)
  return {
    idx, legacy, lines,
    dispatchDate: (idx >= 0 ? members[idx].parsedDispatchDate : draft.get('parsedDispatchDate')) ?? null,
    expiryDate: (idx >= 0 ? members[idx].parsedExpiryDate : draft.get('parsedExpiryDate')) ?? null,
  }
}

/**
 * A client extending an unfilled PO's validity (same lines, same delivery date, later expiry). Writes ONLY
 * that member's expiry + an audit row, and moves the run's dispatch target by as many days as its earliest open expiry
 * moved (Tahsin 2026-11-06; targetAfterExtension). A client's fixed "N days" rule does not stop this; a date moved by hand
 * does. Never the lines or addresses. Anything else in the re-sent document is ignored, exactly as an identical re-forward
 * is. The ship date stays, and held says why, if the PDF names another company or the jump is too big to trust unchecked.
 * Returns false if the order cannot take it, else the new ship date (null = it stayed).
 */
export async function recordExpiryExtension(draft: any, poNumber: string, newExpiry: Date, actor: string, parsedGstin?: string | null): Promise<false | { newTarget: Date | null; held: string | null }> {
  const status = draft.get('status') as string
  if (!['buffering', 'review', 'created'].includes(status)) return false
  const { idx, legacy, lines, dispatchDate, expiryDate } = findMember(draft, poNumber)
  if (idx < 0 && !legacy) return false
  // The run has one ship date, so the earliest expiry among its POs still open sets it. A closed PO has no say.
  const closed = new Set((await PoCloseout.find({ orgId: draft.get('orgId') }).where('poNumber').in(((draft.get('sourcePos') as any[]) ?? []).map(m => m.poNumber)).select('poNumber').lean() as any[]).map(c => c.poNumber as string))
  const earliestOpen = (list: { poNumber?: string; parsedExpiryDate?: Date | null }[]) =>
    list.filter(m => !closed.has(String(m.poNumber)) && m.parsedExpiryDate).map(m => new Date(m.parsedExpiryDate as Date)).sort((a, b) => a.getTime() - b.getTime())[0] ?? null
  const before = idx >= 0 ? earliestOpen(((draft.get('sourcePos') as any[]) ?? []).map(plain)) : expiryDate
  const revisions = ((draft.get('revisions') as any[]) ?? []).map(plain)
  revisions.push({
    poNumber, revisedAt: new Date(), appliedBy: actor, draftStatus: status,
    summary: `expiry extended ${dayOf(expiryDate) ?? 'unset'} → ${dayOf(newExpiry)}`,
    priorDispatchDate: dispatchDate ?? undefined, priorExpiryDate: expiryDate ?? undefined,
    priorLines: lines,
  })
  if (idx >= 0) {
    const members: any[] = ((draft.get('sourcePos') as any[]) ?? []).map(plain)
    members[idx] = { ...members[idx], parsedExpiryDate: newExpiry }
    draft.set({ sourcePos: members }); draft.markModified('sourcePos')
    if (members.length === 1) draft.set({ parsedExpiryDate: newExpiry })
  } else {
    draft.set({ parsedExpiryDate: newExpiry })
  }
  // The batch's own expiry only ever moves later here. A shorter date from an email waits for a person.
  const runExpiry = draft.get('poExpiryDate') as Date | null
  const soleMember = idx < 0 || ((draft.get('sourcePos') as any[]) ?? []).length === 1
  if (soleMember && (!runExpiry || newExpiry > new Date(runExpiry))) draft.set({ poExpiryDate: newExpiry })
  const after = idx >= 0 ? earliestOpen(((draft.get('sourcePos') as any[]) ?? []).map(plain)) : newExpiry
  const proposed = after && !draft.get('targetMoved') ? targetAfterExtension(draft.get('dispatchTargetDate') as Date | null, before, after) : null
  const company = (g: unknown) => String(g ?? '').slice(2, 12)
  const priorTarget = draft.get('dispatchTargetDate') as Date | null
  const jumpDays = proposed && priorTarget ? (proposed.getTime() - new Date(priorTarget).getTime()) / (24 * 60 * 60 * 1000) : 0
  // Fails closed: a PDF that doesn't confirm the company does not get to move a ship date.
  const orderCompany = company(draft.get('clientGstin'))
  const held = !proposed ? null
    : !orderCompany || company(parsedGstin) !== orderCompany ? 'the PDF does not confirm it is the same company as this order'
    : jumpDays > MAX_AUTO_EXTENSION_DAYS ? `it would move more than ${MAX_AUTO_EXTENSION_DAYS} days in one go`
    : null
  const newTarget = held ? null : proposed
  if (newTarget) {
    draft.set({ dispatchTargetDate: newTarget, rush: isRush(newTarget, new Date()) })
    revisions[revisions.length - 1].summary += `; ship date ${dayOf(priorTarget)} → ${dayOf(newTarget)}`
  }
  draft.set({ revisions }); draft.markModified('revisions')
  await draft.save()
  if (newTarget) await propagateDispatchDate(draft.get('orgId') as string, draft)
  return { newTarget, held }
}

/**
 * Apply one revised member PO to the run that already holds it. Caller owns loading the draft (and the
 * decision that this IS a revision); this does the work and reports exactly what it did.
 */
export async function applyPoRevision(
  orgId: string, draft: any, revised: RevisedPo, actor: string,
): Promise<ApplyRevisionResult> {
  const members: any[] = ((draft.get('sourcePos') as any[]) ?? []).map(plain)
  const { idx, legacy, lines: storedLines, dispatchDate: priorDispatch, expiryDate: priorExpiry } =
    findMember(draft, revised.poNumber)

  const incoming = revised.lines.map(rawLine)
  const lineDiff = diffPoLines(storedLines, incoming)
  const dateDiff = diffPoDates(priorDispatch, priorExpiry, revised.dispatchDate, revised.expiryDate)

  // An identical re-forward: the keyword said "revised" but the document orders exactly what we hold.
  if (!hasLineChanges(lineDiff) && !dateDiff.changed) return { ok: false, reason: 'no_changes', lineDiff, dateDiff }

  const status = draft.get('status') as string
  if (!['buffering', 'review', 'created'].includes(status)) {
    return { ok: false, reason: 'run_not_revisable', lineDiff, dateDiff }
  }

  // THE hard refusal. Member numbers only (a multi-PO run's own `poNumber` is a joined label, never a
  // number a challan carries); a legacy draft's own number IS real, so include it there.
  const memberPoNos = [...new Set([
    ...members.map(m => m.poNumber),
    ...(legacy ? [draft.get('poNumber')] : []),
    revised.poNumber,
  ].filter(Boolean) as string[])]
  if (await hasDispatchHistory(orgId, memberPoNos)) {
    try {
      await emitFlag({
        orgId, type: 'po_revision_blocked', source: 'po_ingestion', severity: 'critical',
        audience: ['plant_manager', 'ops_manager'],
        message: `${revised.poNumber} was revised by the client (${diffSummaryLine(lineDiff, dateDiff)}) but part of this order has already shipped — MFlow did not change it. Settle it as a credit note, a short-close, or a top-up shipment.`,
        payload: { poNumber: revised.poNumber, poDraftId: String(draft._id), diff: lineDiff },
        createdBy: actor,
      })
    } catch (e) { console.error('[po revision] blocked-flag failed (non-fatal)', e) }
    return { ok: false, reason: 'dispatch_history', lineDiff, dateDiff }
  }

  // Archive the version being replaced BEFORE overwriting it — append-only.
  const revisions = ((draft.get('revisions') as any[]) ?? []).map(plain)
  revisions.push({
    poNumber: revised.poNumber, revisedAt: new Date(), appliedBy: actor, draftStatus: status,
    summary: diffSummaryLine(lineDiff, dateDiff),
    priorDispatchDate: priorDispatch ?? undefined, priorExpiryDate: priorExpiry ?? undefined,
    priorLines: storedLines,
  })

  const member = {
    poNumber: revised.poNumber,
    clientGstin: (idx >= 0 ? members[idx].clientGstin : null) ?? revised.clientGstin ?? draft.get('clientGstin'),
    parsedDispatchDate: revised.dispatchDate ?? (idx >= 0 ? members[idx].parsedDispatchDate : null) ?? null,
    parsedExpiryDate: revised.expiryDate ?? (idx >= 0 ? members[idx].parsedExpiryDate : null) ?? null,
    // Rebuilding the member must not drop its addresses — the invoice reads both from here.
    deliveryAddress: revised.deliveryAddress ?? (idx >= 0 ? members[idx].deliveryAddress : null) ?? null,
    billingAddress: revised.billingAddress ?? (idx >= 0 ? members[idx].billingAddress : null) ?? null,
    // The revised PDF replaces the old one; without one the member keeps its file (and its removed mark).
    fileUrl: revised.fileUrl ?? (idx >= 0 ? members[idx].fileUrl : null) ?? null,
    fileRemovedAt: revised.fileUrl ? null : (idx >= 0 ? members[idx].fileRemovedAt : null) ?? null,
    lines: incoming,
  }
  if (idx >= 0) members[idx] = member
  else members.push(member)

  // Rebuild the run's determined lines over the new aggregate. An EXISTING SKU keeps its determined
  // mapping — a revision moves quantities and prices, never the product a SKU maps to, and re-running
  // determineLines over it would overwrite a human's manual correction with a fresh LLM guess (and pay
  // for a Claude call to do it). Only genuinely new SKUs are determined.
  const aggregated = aggregatePoLines(members.map(m => ({ lines: (m.lines ?? []) as any[] })))
  const oldLines = ((draft.get('lines') as any[]) ?? []).map(plain)
  const byOld = new Map<string, any>(oldLines.map((l: any) => [l.clientSku, l]))
  const freshSkus = aggregated.filter(a => !byOld.has(a.clientSku))
  const determined = freshSkus.length
    ? await determineLines(orgId, member.clientGstin ?? '', (draft.get('clientName') as string) ?? '', freshSkus)
    : []
  const byFresh = new Map<string, any>((determined as any[]).map(l => [l.clientSku, l]))
  const lines = aggregated.map((a: any) => {
    const prev = byOld.get(a.clientSku)
    if (!prev) return byFresh.get(a.clientSku)
    return {
      ...prev,
      description: a.description ?? prev.description,
      qty: num(a.qty),
      // `?? prev` on price/hsn/gstRate: a field the revision didn't print is a parse gap, not a removal.
      unitPrice: a.unitPrice ?? prev.unitPrice ?? null,
      hsn: a.hsn ?? prev.hsn,
      gstRate: a.gstRate ?? prev.gstRate ?? null,
    }
  }).filter(Boolean)

  // Dates: written automatically ONLY while the run is `buffering`, where the date is machine-set from
  // the parse anyway. On `review`/`created` the date may be a human's, and moving it reschedules every
  // job on the order — so a date move there is REPORTED (dateDiff) and left to a person.
  // A client with a fixed "N days after PO date" rule (services/clientPoDates) — a revision never moves its dates.
  let datesApplied = false
  // A date moved by hand in the PO aggregator stays too.
  if (status === 'buffering' && !draft.get('targetMoved') && !(await hasFixedPoDate(orgId, draft.get('clientGstin') as string))) {
    const effectives = members
      .map(m => dueDateFromParsed(m.parsedDispatchDate ?? null, m.parsedExpiryDate ?? null))
      .filter((d): d is Date => !!d)
      .sort((a, b) => a.getTime() - b.getTime())
    if (effectives.length) {
      draft.set({
        dispatchTargetDate: effectives[0],
        poExpiryDate: revised.expiryDate ?? draft.get('poExpiryDate'),
        rush: isRush(effectives[0], new Date()),
      })
      datesApplied = true
    }
  }

  if (members.length === 1) {
    draft.set({ parsedDispatchDate: member.parsedDispatchDate ?? undefined, parsedExpiryDate: member.parsedExpiryDate ?? undefined })
  }
  draft.set({ sourcePos: members, lines, revisions })
  draft.markModified('sourcePos'); draft.markModified('lines'); draft.markModified('revisions')
  await draft.save()

  if (status !== 'created') {
    return {
      ok: true, mode: 'draft', lineDiff, dateDiff, datesApplied,
      jobsUpdated: 0, jobsCreated: 0, jobsCancelled: 0, overproduced: [], stalePriceSkus: [], held: [],
    }
  }
  return reconcileJobs(orgId, draft, members, lines, byOld, revised, lineDiff, dateDiff, datesApplied, actor)
}

// The `created` half: write the revised numbers onto the live jobs. Keyed off the AGGREGATE (not the
// member diff) because a run can hold several member POs — a SKU dropped from this PO may still be
// ordered by a sibling (so its job is re-targeted, not cancelled), and a SKU added here may already
// have a job for the same reason.
async function reconcileJobs(
  orgId: string, draft: any, members: any[], lines: any[], byOld: Map<string, any>,
  revised: RevisedPo, lineDiff: PoLineDiff, dateDiff: DateDelta, datesApplied: boolean, actor: string,
): Promise<RevisionApplied> {
  const held: HeldItem[] = []
  const overproduced: { clientSku: string; packedUnits: number; newTarget: number }[] = []
  let jobsUpdated = 0, jobsCreated = 0, jobsCancelled = 0

  const newBySku = new Map<string, any>(lines.map(l => [l.clientSku, l]))
  const touched = [...new Set([...lineDiff.changed, ...lineDiff.added, ...lineDiff.removed].map(d => d.clientSku))]

  for (const sku of touched) {
    const line = newBySku.get(sku)
    const prev = byOld.get(sku)

    // Gone from the whole run → cancel its job (reversible via /jobs/:id/reopen).
    if (!line) {
      if (!prev?.jobId) continue
      const job = await ProductionJob.findOne({ _id: prev.jobId, orgId })
      if (!job) { held.push({ clientSku: sku, reason: 'job_missing' }); continue }
      if (job.get('dispatchState') && job.get('dispatchState') !== 'not_dispatched') {
        held.push({ clientSku: sku, reason: 'job_dispatched' }); continue
      }
      if (!['pending', 'in_progress', 'qc_hold', 'completed'].includes(job.get('status') as string)) {
        held.push({ clientSku: sku, reason: 'job_not_cancellable', detail: String(job.get('status')) }); continue
      }
      await cancelJobWithCleanup(orgId, job, actor, `po_revised: ${revised.poNumber} no longer orders ${sku}`)
      jobsCancelled++
      continue
    }

    // New to the run → no job is built for it: jobs are no longer created (Tahsin 2026-10-18). The order line
    // itself is already updated above, and that is what demand, the planner and dispatch read.
    if (!prev?.jobId) continue

    // Quantity and/or price moved → rewrite the job's copies + its still-open tasks.
    const job = await ProductionJob.findOne({ _id: prev.jobId, orgId })
    if (!job) { held.push({ clientSku: sku, reason: 'job_missing' }); continue }
    if (job.get('dispatchState') && job.get('dispatchState') !== 'not_dispatched') {
      held.push({ clientSku: sku, reason: 'job_dispatched' }); continue
    }
    if (job.get('status') === 'cancelled') {
      held.push({ clientSku: sku, reason: 'job_not_cancellable', detail: 'cancelled' }); continue
    }

    const packG = num(line.packSizeGrams)
    const newUnits = num(line.qty)
    const packed = num(job.get('packedUnits'))
    job.set({
      qty: (newUnits * packG) / 1000,
      targetUnits: newUnits,
      unitSellPrice: line.unitPrice ?? undefined,
      hsn: line.hsn ?? undefined,
      gstRate: line.gstRate ?? undefined,
      sourceAllocations: allocationsForSku(sku, members as SourcePo[]),
    })
    // Carton already recorded a pack count: its shortfall was computed against the OLD target, so
    // restate it. (The makeup child spawns at task completion, not from this field — a job already
    // cartoned needs a deliberate top-up, which is why the email says so.)
    if (packed > 0) job.set('shortfallUnits', Math.max(0, newUnits - packed))
    await job.save()
    await retargetOpenTasks(orgId, job)
    jobsUpdated++
    if (packed > newUnits) overproduced.push({ clientSku: sku, packedUnits: packed, newTarget: newUnits })
  }

  // A newly-spawned job stamped line.jobId — persist it.
  draft.set({ lines })
  draft.markModified('lines')
  await draft.save()

  const stalePriceSkus = await findStalePriceSkus(orgId, revised.poNumber, lineDiff, byOld)

  try {
    await emitRevisionFlags(orgId, draft, revised, lineDiff, dateDiff, { overproduced, stalePriceSkus, held, jobsUpdated, jobsCreated, jobsCancelled }, actor)
  } catch (e) { console.error('[po revision] flags failed (revision WAS applied)', e) }

  return {
    ok: true, mode: 'jobs', lineDiff, dateDiff, datesApplied,
    jobsUpdated, jobsCreated, jobsCancelled, overproduced, stalePriceSkus, held,
  }
}

// A price move on the job does NOT reach what is already cartoned or already on a challan: FG lots
// (finishedGoods.ts) and challan lines (poInvoiceDispatch.ts) each take their OWN copy of
// unitSellPrice, and the challan line is what the invoice, AR, GRN reconcile and debit-note rate match
// all read. So a revised price with either of those present is a disagreement only a person can settle.
async function findStalePriceSkus(
  orgId: string, poNumber: string, lineDiff: PoLineDiff, byOld: Map<string, any>,
): Promise<string[]> {
  const moved = lineDiff.changed.filter(d => d.priceChanged).map(d => d.clientSku)
  if (!moved.length) return []
  const jobIdBySku = new Map(moved.map(s => [s, byOld.get(s)?.jobId]).filter(([, j]) => !!j) as [string, any][])
  const jobIds = [...jobIdBySku.values()]
  const [lots, challans] = await Promise.all([
    jobIds.length ? FinishedGoodsLot.find({ orgId, jobId: { $in: jobIds } }).select('jobId').lean() : [],
    Challan.find({ orgId, poNumbers: poNumber, 'lines.clientSku': { $in: moved } }).select('lines.clientSku').lean(),
  ])
  const stale = new Set<string>()
  const skuByJob = new Map([...jobIdBySku].map(([sku, j]) => [String(j), sku]))
  for (const l of lots as any[]) {
    const sku = skuByJob.get(String(l.jobId))
    if (sku) stale.add(sku)
  }
  for (const c of challans as any[]) {
    for (const l of c.lines ?? []) if (moved.includes(l.clientSku)) stale.add(l.clientSku)
  }
  return [...stale]
}

// Board + email signals for a revision that touched a LIVE run. The two that matter are the ones a
// rewrite cannot fix: stock already made that nobody now wants, and money already stamped at the old
// price. The applied-revision row itself is `info` — a record, not a page.
async function emitRevisionFlags(
  orgId: string, draft: any, revised: RevisedPo, lineDiff: PoLineDiff, dateDiff: DateDelta,
  r: {
    overproduced: { clientSku: string; packedUnits: number; newTarget: number }[]
    stalePriceSkus: string[]; held: HeldItem[]
    jobsUpdated: number; jobsCreated: number; jobsCancelled: number
  },
  actor: string,
): Promise<void> {
  const payload = { poNumber: revised.poNumber, poDraftId: String(draft._id) }

  if (r.jobsUpdated || r.jobsCreated || r.jobsCancelled) {
    await emitFlag({
      orgId, type: 'po_revised', source: 'po_ingestion', severity: 'info',
      audience: ['plant_manager', 'ops_manager', 'supervisor'],
      message: `${revised.poNumber} revised by the client — ${diffSummaryLine(lineDiff, dateDiff)}. ${r.jobsUpdated} job(s) re-targeted, ${r.jobsCreated} added, ${r.jobsCancelled} cancelled.`,
      payload: { ...payload, diff: lineDiff }, createdBy: actor,
    })
  }

  for (const o of r.overproduced) {
    await emitFlag({
      orgId, type: 'po_revision_overproduced', source: 'po_ingestion', severity: 'warning',
      audience: ['plant_manager', 'ops_manager', 'supervisor'],
      message: `${revised.poNumber}: ${o.clientSku} is already packed at ${o.packedUnits} units but the revision now orders only ${o.newTarget}. ${o.packedUnits - o.newTarget} units have no order behind them.`,
      payload: { ...payload, ...o }, createdBy: actor,
    })
  }

  if (r.stalePriceSkus.length) {
    await emitFlag({
      // critical: this is money on an invoice. The FG lot / challan line still carries the OLD price,
      // and the challan line is what we bill from — a rewrite of the job cannot reach it.
      orgId, type: 'po_revision_price_stale', source: 'po_ingestion', severity: 'critical',
      audience: ['plant_manager', 'ops_manager'],
      message: `${revised.poNumber}: the client revised the price on ${r.stalePriceSkus.join(', ')}, but finished stock or a challan was already costed at the old price. Check what has been billed before it is invoiced.`,
      payload: { ...payload, skus: r.stalePriceSkus }, createdBy: actor,
    })
  }

  if (r.held.length) {
    await emitFlag({
      orgId, type: 'po_revision_held', source: 'po_ingestion', severity: 'warning',
      audience: ['plant_manager', 'ops_manager'],
      message: `${revised.poNumber} was revised but ${r.held.length} line(s) could not be applied automatically (${r.held.map(h => `${h.clientSku}: ${h.reason}`).join('; ')}). Open the order and finish it by hand.`,
      payload: { ...payload, held: r.held }, createdBy: actor,
    })
  }

  // The PO price is the contract; a revised price that disagrees with the SKU master has to be settled
  // on Price Discrepancies exactly as it would on a first ingestion.
  if (lineDiff.changed.some(d => d.priceChanged)) {
    await flagPoPriceMismatches(
      orgId, revised.poNumber, (revised.clientGstin ?? draft.get('clientGstin')) as string,
      revised.lines, actor,
    )
  }
}
