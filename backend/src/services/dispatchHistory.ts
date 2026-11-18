import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import { memberPosFromDraft, dispatchedForPo, computeMlot } from './poCloseout'
import { DISPATCHED_STATUSES } from './dispatchAttribution'

export interface DispatchHistoryRow {
  poNumber: string; clientGstin: string; clientName: string | null
  draftId: string   // the PoDraft this member PO belongs to — deleting it removes every member PO + job on it
  status: 'open' | 'closed'; closeReason: 'all_dispatched' | 'expired' | null
  // orderedValue/dispatchedValue/receivedValue/mlotTotal are always the PO's LIFETIME totals — a date
  // filter only decides which PO rows are relevant to a period, it must never make one PO row internally
  // inconsistent (e.g. ordered=lifetime but dispatched=partial would make a fully-shipped PO look
  // under-delivered just because part of it shipped outside the window). dispatchedInWindow is the ONE
  // period-scoped figure, null when no window is set — for period aggregates (e.g. the page's totals
  // strip), not for per-row display.
  orderedValue: number; dispatchedValue: number; receivedValue: number | null; dispatchedInWindow: number | null
  // mlotTotal is the money-left-on-table value. Final for closed POs; for an OPEN PO that already has a
  // GRN it's a PROVISIONAL recon gap (dispatched−received only) with mlotProvisional=true; null otherwise.
  mlotTotal: number | null; mlotProvisional: boolean; grnUploaded: boolean
  poReceivedAt: string   // when the order itself was entered into MFlow (PoDraft.createdAt) — distinct
                          // from dispatchTargetDate, which is when it's due to ship.
  dispatchTargetDate: string; dispatchedAt: string | null
  dispatchDays: string[]   // every IST calendar day this PO shipped on — the frontend's day filter matches any of them
  challanIds: string[]
  // What the Dispatcher's PO column shows. Open POs split by today's date against the target and expiry;
  // closed POs by shipped vs ordered units. closeReason above is NOT used for this: it reads
  // 'all_dispatched' on every close-out ever written, including POs closed with nothing shipped.
  poState: PoState; poStateNote: string | null
}

export type PoState = 'open' | 'open_late' | 'open_expired' | 'closed_full' | 'closed_short'

// Open: on time / past target but still valid / past expiry. Days are IST calendar days.
export function openPoState(targetIso: string, expiryIso: string | null, now: Date = new Date()): PoState {
  const today = istDay(now.getTime())
  const target = istDay(Date.parse(targetIso))
  const expiry = expiryIso ? istDay(Date.parse(expiryIso)) : target
  if (target >= today) return 'open'
  return expiry >= today ? 'open_late' : 'open_expired'
}

// Closed: fully shipped, or closed with a balance never shipped — and how/when it was closed, for the hover.
function closedPoState(snap: any): { poState: PoState; poStateNote: string } {
  const ordered = Number(snap.orderedUnits) || 0, shipped = Number(snap.dispatchedUnits) || 0
  const full = ordered > 0 && shipped >= ordered
  const how = snap.closedBy === 'system' ? 'automatically' : snap.closedBy ? 'by hand' : null
  const parts = [
    `Closed ${snap.closedAt ? new Date(snap.closedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : ''}${how ? ` ${how}` : ''}`.trim(),
    snap.closeNote ? String(snap.closeNote) : null,
    `${shipped.toLocaleString('en-IN')} of ${ordered.toLocaleString('en-IN')} units shipped`,
  ].filter(Boolean)
  return { poState: full ? 'closed_full' : 'closed_short', poStateNote: parts.join(' · ') }
}

// A dispatch timestamp (ms) → its IST calendar day (YYYY-MM-DD). IST is a fixed +5:30 offset, so a
// simple shift-then-slice is exact — matches the frontend's istDayKey and the All Tasks board's basis.
const istDay = (ms: number) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

const key = (po: string, gstin: string) => `${po}|||${gstin}`

// Which PO numbers had at least one challan dispatched inside [from,to] — a SINGLE pair of batched
// queries (mirrors the attribution rule in dispatchAttribution.ts's attributedDispatchLines: a
// single-PO-tagged challan, or a legacy/untagged challan reached via its line's single-PO job) instead of
// running that same check once per PO. Lets the caller skip the expensive per-PO dispatchedForPo() call
// for every PO that provably has nothing in the window, which is most of them for a narrow window like
// "Today" — the date filter used to be applied only after doing all that work, which is why picking a
// narrower window never made the page faster.
async function posDispatchedInWindow(orgId: string, from?: Date, to?: Date): Promise<Set<string>> {
  const range: Record<string, Date> = {}
  if (from) range.$gte = from
  if (to) range.$lte = to
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, dispatchedAt: range })
    .select('poNumbers lines.jobId').lean()
  const pos = new Set<string>()
  const jobIds = new Set<string>()
  for (const c of challans as any[]) {
    const p = (c.poNumbers as string[] | undefined) ?? []
    if (p.length === 1) pos.add(p[0])
    for (const l of (c.lines as any[]) ?? []) if (l.jobId) jobIds.add(String(l.jobId))
  }
  if (jobIds.size) {
    const jobs = await ProductionJob.find({ orgId, _id: { $in: [...jobIds] } }).select('poNumber').lean()
    for (const j of jobs as any[]) if (j.poNumber) pos.add(j.poNumber as string)
  }
  return pos
}

// One row per member PO across the org. Closed POs read their frozen PoCloseout; open POs derive live.
// The date filter/sort key off ACTUAL dispatch date (when goods actually shipped), NOT the PO's target
// date — a future-dated PO shipped in partial loads should appear under the day it was dispatched. Each
// row carries its latest dispatch date (within the window); target date stays as a separate column.
export async function buildDispatchHistory(orgId: string, from?: Date, to?: Date, opts?: {
  // A never-dispatched PO has no dispatch date to window against, so it's dropped by the window by
  // default (right for /dispatch-history — "what shipped in this period"). GRN Reconciliation instead
  // wants "what's due/expected in this period" to include not-yet-shipped POs, so it falls back to the
  // PO's target date for those rows — matching what this page's client-side filter used to do.
  includeUndispatchedInWindow?: boolean
  // Narrow to ONE client at the query, not after the fact. Dispatcher defaults to a single client, and
  // without this every request still paid for the whole org (263 of 310 POs are one client) just to have
  // the browser discard the rest. A PO's client never changes, so this is safe to push all the way down.
  // Several clients can be picked at once (owner 2026-11-18).
  clientName?: string | string[]
}): Promise<DispatchHistoryRow[]> {
  const fromMs = from?.getTime(), toMs = to?.getTime()
  const windowed = fromMs != null || toMs != null

  // NOT .lean(): memberPosFromDraft (services/poCloseout.ts) calls draft.get(...), which requires a
  // hydrated Mongoose document — matches how every other caller of that helper invokes it.
  //
  // Projected to EXCLUDE sourcePos.lines / lines (the per-SKU order data) on this first pass. Checked
  // directly against the cluster: fetching those two nested arrays for all ~115 open drafts costs ~4.5s
  // on their own, every time, regardless of the date window — while every other field on those same
  // drafts costs well under a second. memberPosFromDraft degrades gracefully with lines absent (an empty
  // loop → orderedValue 0), so this pass gets every PO's identity + target date cheaply; the real ordered
  // value is fetched below for only the POs that actually end up relevant to this call.
  const LIGHT_DRAFT_FIELDS = 'sourcePos.poNumber sourcePos.clientGstin poNumber clientGstin clientName dispatchTargetDate poExpiryDate createdAt status'
  const draftQuery: Record<string, unknown> = { orgId, status: { $ne: 'discarded' } }
  const clientNames = opts?.clientName == null ? [] : Array.isArray(opts.clientName) ? opts.clientName : [opts.clientName]
  if (clientNames.length) draftQuery.clientName = clientNames.length === 1 ? clientNames[0] : { $in: clientNames }

  // The window is pushed INTO the draft query rather than applied to the results. This used to fetch
  // every non-discarded draft in the org on every request and narrow afterwards in JS — measured at
  // 675ms for 114 drafts versus 54ms for the 4 a "Today" window actually needs, and it was the single
  // biggest cost on the page. That means waiting for posDispatchedInWindow instead of racing it (one
  // extra round trip, worth it many times over). A draft is in scope when any member PO shipped inside
  // the window, or — for the "what's due" view — its own target date falls inside it; the targetDate
  // fallback to createdAt below is mirrored here so dateless drafts aren't silently dropped.
  const relevantPos = windowed ? await posDispatchedInWindow(orgId, from, to) : null
  if (windowed) {
    const dateCond: Record<string, Date> = {}
    if (from) dateCond.$gte = from
    if (to) dateCond.$lte = to
    const or: Record<string, unknown>[] = []
    if (relevantPos!.size) or.push({ 'sourcePos.poNumber': { $in: [...relevantPos!] } })
    if (opts?.includeUndispatchedInWindow) {
      or.push({ dispatchTargetDate: dateCond })
      or.push({ dispatchTargetDate: null, createdAt: dateCond })
    }
    if (!or.length) return []            // nothing shipped in-window and no due-date fallback → no rows
    draftQuery.$or = or
  }
  const drafts = await PoDraft.find(draftQuery).select(LIGHT_DRAFT_FIELDS)

  // Dedupe member POs (first draft wins), remembering the PO's target date. orderedValue is a 0
  // placeholder here (lines wasn't fetched) — filled in for real below, for whichever POs are relevant.
  const members = new Map<string, { poNumber: string; clientGstin: string; clientName: string | null; draftId: string; orderedValue: number; targetDate: Date; expiryDate: Date | null; receivedAt: Date; draftStatus: string }>()
  for (const d of drafts) {
    const targetDate = (d.dispatchTargetDate as Date) ?? (d.createdAt as Date)
    const receivedAt = d.createdAt as Date
    const expiryDate = (d.get('poExpiryDate') as Date | null) ?? null
    const draftStatus = d.get('status') as string
    for (const m of memberPosFromDraft(d as any)) {
      const k = key(m.poNumber, m.clientGstin)
      if (!members.has(k)) members.set(k, { poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: (d.clientName as string) ?? null, draftId: String(d._id), orderedValue: m.orderedValue, targetDate, expiryDate, receivedAt, draftStatus })
    }
  }

  // A member PO is relevant to a windowed call when either it has a challan dispatched in-window
  // (relevantPos, precomputed once for the org above) or — for GRN Reconciliation's "what's due" view —
  // its target date falls in the window. An unwindowed call (po.ts, /dispatch-history "All") treats
  // every member as relevant. Used both to scope the two queries below to a handful of POs instead of
  // the whole org, and (in the per-PO loop further down) to skip the expensive live-dispatch lookup for
  // anything provably outside the window.
  const isRelevant = (m: { poNumber: string; targetDate: Date }): boolean => {
    if (!windowed) return true
    if (relevantPos!.has(m.poNumber)) return true
    return !!(opts?.includeUndispatchedInWindow &&
      (fromMs == null || m.targetDate.getTime() >= fromMs) && (toMs == null || m.targetDate.getTime() <= toMs))
  }
  const relevantMembers = [...members.values()].filter(isRelevant)
  const relevantDraftIds = [...new Set(relevantMembers.map(m => m.draftId))]
  const relevantPoNumbers = [...new Set(relevantMembers.map(m => m.poNumber))]

  // Two more fetches, now scoped to only the relevant POs instead of the whole org:
  //  • closeouts — was previously fetched unscoped up front (every closed PO ever, org-wide).
  //  • heavyDrafts — the real ordered value needs the expensive sourcePos/lines fields skipped above;
  //    fetch them only for the drafts behind a relevant member.
  const [closeouts, heavyDrafts] = await Promise.all([
    relevantPoNumbers.length ? PoCloseout.find({ orgId, poNumber: { $in: relevantPoNumbers } }).lean() : Promise.resolve([]),
    relevantDraftIds.length ? PoDraft.find({ orgId, _id: { $in: relevantDraftIds } }).select('sourcePos poNumber lines clientGstin') : Promise.resolve([]),
  ])
  const closeoutByPo = new Map(closeouts.map(c => [key(c.poNumber as string, c.clientGstin as string), c]))
  for (const d of heavyDrafts) {
    for (const m of memberPosFromDraft(d as any)) {
      const existing = members.get(key(m.poNumber, m.clientGstin))
      if (existing) existing.orderedValue = m.orderedValue
    }
  }

  // Each member PO's row is independent of every other — fetch them all concurrently instead of one
  // sequential await per PO. With 100+ open POs a serial loop means 100+ round trips to Atlas one at a
  // time (same failure mode as the Daily Review 503 fix); Promise.all fires them together.
  const rawRows = await Promise.all([...members.values()].map(async (m): Promise<DispatchHistoryRow | null> => {
    const targetDate = new Date(m.targetDate).toISOString()
    const snap = closeoutByPo.get(key(m.poNumber, m.clientGstin))
    if (snap) {
      return {
        poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: (snap.clientName as string) ?? m.clientName,
        draftId: m.draftId,
        status: 'closed' as const, closeReason: snap.closeReason as 'all_dispatched' | 'expired',
        poReceivedAt: new Date(m.receivedAt).toISOString(),
        orderedValue: snap.orderedValue as number, dispatchedValue: snap.dispatchedValue as number,
        receivedValue: (snap.receivedValue as number | null) ?? null, mlotTotal: snap.mlotTotal as number, mlotProvisional: false,
        // A closed PO's snapshot has no per-line dispatch dates to window against, so its FULL lifetime
        // value counts toward a period total whenever it shows up in that period — a known, accepted gap
        // (closed POs are the less common case for "what shipped this month" reconciliation).
        dispatchedInWindow: (from != null || to != null) ? (snap.dispatchedValue as number) : null,
        grnUploaded: (snap.receivedValue as number | null) != null,
        dispatchTargetDate: targetDate, dispatchedAt: null, dispatchDays: [],
        challanIds: ((snap.challanIds as any[]) ?? []).map(String),
        ...closedPoState(snap),
      }
    }
    // Skip the expensive live-dispatch lookup for a PO that isRelevant() already says can't appear in a
    // windowed result — it would be dropped by the window filter below regardless of what
    // dispatchedForPo returns, so there is nothing correctness-wise to lose by not calling it.
    if (!isRelevant(m)) return null
    const d = await dispatchedForPo(orgId, m.poNumber, m.clientGstin, { from, to })
    // A run already marked completed/expired is "closed" (a legacy close, pre-snapshot). For a closed PO
    // MLOT is final, so compute it live (ordered−dispatched + dispatched−received) even without a snapshot.
    // MLOT always uses the LIFETIME dispatched value (d.value), never the windowed one — a period filter
    // must not make a PO's true ordered/received gap look bigger or smaller than it is.
    const closed = m.draftStatus === 'completed' || m.draftStatus === 'expired'
    const mlot = computeMlot({ orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue })
    // Closed → final MLOT. Open but a GRN is already in → PROVISIONAL MLOT = the recon gap alone
    // (dispatched−received); the dispatch gap is excluded because more may still ship. Open with no GRN
    // yet → nothing meaningful (dispatched<ordered just means unfinished), so blank.
    let mlotTotal: number | null = null
    let mlotProvisional = false
    if (closed) mlotTotal = mlot.mlotTotal
    else if (d.receivedValue != null) { mlotTotal = mlot.reconGap ?? 0; mlotProvisional = true }
    return {
      poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: m.clientName,
      draftId: m.draftId,
      status: (closed ? 'closed' : 'open') as 'closed' | 'open',
      closeReason: m.draftStatus === 'expired' ? 'expired' as const : m.draftStatus === 'completed' ? 'all_dispatched' as const : null,
      poReceivedAt: new Date(m.receivedAt).toISOString(),
      orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue, dispatchedInWindow: d.windowedValue,
      mlotTotal, mlotProvisional, grnUploaded: d.receivedValue != null,
      dispatchTargetDate: targetDate, dispatchedAt: null, dispatchDays: [],
      challanIds: d.challanIds,
      ...(closed
        // A legacy close with no snapshot: no unit counts survive, so compare value.
        ? { poState: (d.value >= m.orderedValue && m.orderedValue > 0 ? 'closed_full' : 'closed_short') as PoState, poStateNote: 'Closed before close records were kept' }
        : { poState: openPoState(targetDate, m.expiryDate ? new Date(m.expiryDate).toISOString() : null), poStateNote: null }),
    }
  }))
  const rows: DispatchHistoryRow[] = rawRows.filter((r): r is DispatchHistoryRow => r != null)

  // Actual dispatch dates per PO come from its challans' dispatchedAt (a consolidated challan shares one
  // dispatchedAt across its POs). Load them once and map by challan id.
  const allChallanIds = [...new Set(rows.flatMap(r => r.challanIds))]
  const challans = allChallanIds.length
    ? await Challan.find({ orgId, _id: { $in: allChallanIds } }).select('dispatchedAt').lean()
    : []
  const dispAtById = new Map(challans.map(c => [String(c._id), c.dispatchedAt ? new Date(c.dispatchedAt as Date).getTime() : null]))

  const out: DispatchHistoryRow[] = []
  for (const r of rows) {
    const dates = r.challanIds.map(id => dispAtById.get(id)).filter((t): t is number => t != null)
    let inWindow = dates.some(t => (fromMs == null || t >= fromMs) && (toMs == null || t <= toMs))
    if (!inWindow && dates.length === 0 && opts?.includeUndispatchedInWindow) {
      const targetMs = Date.parse(r.dispatchTargetDate)
      if (!isNaN(targetMs)) inWindow = (fromMs == null || targetMs >= fromMs) && (toMs == null || targetMs <= toMs)
    }
    if (windowed && !inWindow) continue                                   // nothing shipped/due in this range
    // Shown date = latest dispatch at or before the window end (so a "yesterday" filter reads yesterday,
    // even if the PO also shipped again today); fall back to the overall latest.
    const capped = dates.filter(t => toMs == null || t <= toMs)
    const shown = capped.length ? Math.max(...capped) : (dates.length ? Math.max(...dates) : null)
    const dispatchDays = [...new Set(dates.map(istDay))].sort()
    out.push({ ...r, dispatchedAt: shown != null ? new Date(shown).toISOString() : null, dispatchDays })
  }
  // Most recently dispatched first; never-dispatched rows (only present when no window is set) sort last.
  return out.sort((a, b) => (b.dispatchedAt ? Date.parse(b.dispatchedAt) : -Infinity) - (a.dispatchedAt ? Date.parse(a.dispatchedAt) : -Infinity))
}
