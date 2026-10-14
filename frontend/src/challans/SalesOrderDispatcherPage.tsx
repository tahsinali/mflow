import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost, apiDelete } from '../api/client'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { useAuth } from '../auth/AuthContext'
import ThemeToggle from '../ui/ThemeToggle'
import Card from '../ui/Card'
import Badge, { type BadgeTone } from '../ui/Badge'
import Avatar from '../ui/Avatar'
import FillRing from '../ui/FillRing'
import SegmentedControl from '../ui/SegmentedControl'
import { buttonClasses } from '../ui/Button'

// ── Dispatcher — every PO, dispatch/GRN state, and close-out in one table ────────────────────
type GrnStatus = 'awaiting_dispatch' | 'awaiting_grn' | 'discrepancy' | 'reconciled'
interface Triple { units: number; kg: number; value: number }   // same metric in Units / Kg / ₹
interface OverviewRow {
  poNumber: string; clientGstin: string; clientName: string | null; clientShortName: string | null
  draftId: string
  poStatus: 'open' | 'closed'; closeReason: string | null
  dispatchedValue: number; receivedValue: number | null; variance: number
  grnStatus: GrnStatus; grnReceiptId: string | null; grnCount: number
  demand: Triple; dispatched: Triple; accepted: Triple; damaged: Triple; rejected: Triple
  poReceivedAt: string
  mlotTotal: number | null; mlotProvisional: boolean
  dispatchedAt: string | null; dispatchTargetDate: string
}
interface Counts { all: number; awaiting_dispatch: number; awaiting_grn: number; discrepancy: number; reconciled: number }
interface ParsedLine { clientSku: string; batchCode: string | null; receivedQty: number; damagedQty: number | null; rejectedQty: number | null }
interface DetailGrn {
  fileHash: string; uploadedAt: string; uploadedByName: string | null; fileUrl: string | null; parsedPoNumber: string | null
  source: 'upload' | 'inbound_email'; sourceEmailFrom: string | null; parsedLines: ParsedLine[]
}
interface Detail { _id: string; grns: DetailGrn[] }

const grnBadge: Record<GrnStatus, { tone: BadgeTone; label: string }> = {
  awaiting_dispatch: { tone: 'neutral', label: 'not shipped' },
  awaiting_grn: { tone: 'warn', label: 'awaiting GRN' },
  discrepancy: { tone: 'bad', label: 'discrepancy' },
  reconciled: { tone: 'good', label: 'reconciled' },
}
type StatusFilter = 'all' | GrnStatus
type SortKey = 'dispatchedAt' | 'dispatchedValue' | 'receivedValue' | 'variance' | 'poReceivedAt' | 'mlotTotal' | 'fillRate'
  | 'poNumber' | 'clientName' | 'grnStatus' | 'rejected' | 'dispatchTargetDate'
const GRN_STATUS_ORDER: Record<GrnStatus, number> = { awaiting_dispatch: 0, awaiting_grn: 1, discrepancy: 2, reconciled: 3 }
type Basis = 'units' | 'kg' | 'value'
type Win = 'today' | 'd7' | 'next7' | 'all' | 'custom'
const PAGE_SIZE = 50
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const units = (n: number) => n.toLocaleString('en-IN')
const kg = (n: number) => `${n.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`
const fmtBasis = (b: Basis) => (n: number) => b === 'value' ? inr(n) : b === 'kg' ? kg(n) : units(n)
const tripOf = (t: Triple, b: Basis) => b === 'value' ? t.value : b === 'kg' ? t.kg : t.units
const pct = (r: number | null) => r == null ? '—' : `${(r * 100).toFixed(2)}%`
const fmtDate = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '—'
// [from, to] in ms for a window preset; null bound = open-ended. Custom is handled by the caller.
// Narrow, CLOSED (both ends bounded) presets on purpose — see the note inside on why.
// 'all' is the one deliberate exception — no bound on either end sends buildDispatchHistory unwindowed,
// which is the only way to see every PO regardless of dispatch/target date (an org-wide fetch, not a scan
// avoided by a window — it's already scoped to relevant POs either way).
function windowRange(w: Win, now: number): { from: number | null; to: number | null } {
  if (w === 'custom' || w === 'all') return { from: null, to: null }
  const d = new Date(now)
  const dayStart = (offset: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime()
  const dayEnd = (offset: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, 23, 59, 59, 999).getTime()
  // Every window ends at END OF DAY, never at `now`. A PO's dispatchTargetDate is not a date-only
  // value — services/poDates.ts deliberately stamps a bare YYYY-MM-DD at 1:00 PM IST so downstream
  // signals don't read it as midnight. With `to` pinned at the current time, a PO due TODAY sat
  // after the upper bound until 1 PM, so "Today" was empty every morning and the day's orders only
  // appeared after lunch. End-of-day keeps the window closed and narrow (the reason `to` must never
  // be left null — see below); it just stops the clock from cutting the current day in half.
  //
  // `to` must stay BOUNDED. An open upper bound doesn't only widen the display: GRN Reconciliation's
  // "what's due" fallback (server side, includeUndispatchedInWindow) counts an undispatched PO as
  // in-window whenever its target date is after `from` with no upper cap — so "Today" with to:null
  // silently swept in every future-dated open PO, which is most of them, and defeated the whole
  // point of a narrow window. A closed `to` is what lets the server skip POs outside the window
  // instead of just hiding them client-side.
  //
  // Last/Next 7 days both include today — 7 calendar days total, so the other 6 days run
  // backward/forward from today's own date, not from "today" as a 7th day tacked on.
  if (w === 'd7') return { from: dayStart(-6), to: dayEnd(0) }
  if (w === 'next7') return { from: dayStart(0), to: dayEnd(6) }
  return { from: dayStart(0), to: dayEnd(0) }
}
const fmtDateTime = (s: string) => new Date(s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
// Translate a commit/move error code into operator-facing text. Anything unrecognised falls back to the raw code.
function friendlyGrnError(code: string): string {
  if (code === 'po_not_found') return "That PO number doesn't match any PO for this client — check the number and GSTIN."
  if (code === 'parse_expired') return 'Parse expired — re-select this file and try again.'
  if (code === 'same_po') return 'That is already the PO this document is filed under.'
  return code
}

// Every PO, its dispatch/GRN reconciliation, and close-out in one table. GRN document ingest is its
// own page (GrnUploadFormPage.tsx at /upload-grn), linked from here rather than a separate nav item.
export default function SalesOrderDispatcherPage() {
  const { user } = useAuth()
  const canDelete = !!user && (user.roles.includes('plant_manager') || user.roles.includes('ops_manager'))   // matches DELETE /po/:id's own gate
  const [overview, setOverview] = useState<OverviewRow[]>([])
  const [allClients, setAllClients] = useState<string[]>([])   // every client in the org, from the server — the dropdown's options
  const [moneyAccess, setMoneyAccess] = useState(true)   // false → ₹ figures are server-redacted to 0; hide the ₹ view option
  const [now] = useState(() => Date.now())   // stable clock for the time-window presets
  const [loaded, setLoaded] = useState(false)
  const [listErr, setListErr] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)   // draftId of the PO being deleted
  const [status, setStatus] = useStickyState('grn.status', 'all') as [StatusFilter, (v: StatusFilter) => void]
  // Defaults to ALL clients. It used to default to FirstClub, who were the dominant client when that
  // was decided — but the book moved and the constant didn't: of 134 open POs, Zomato Hyperpure has 53
  // and MOKSH 52, against FirstClub's 23. So four of every five open orders sat outside the default,
  // and anyone opening this page landed on the smallest of the three real books with no hint that the
  // rest existed. A default that hides most of the work is worse than one extra click to narrow.
  //
  // The cost of not narrowing is small: the window filter (default "today") already bounds the query,
  // so the client filter was never carrying the weight on a first load.
  const [clientFilter, setClientFilter] = useStickyState('grn.client', '')
  const [q, setQ] = useStickyState('grn.q')
  // Sort defaults to Dispatch Target ASCENDING — soonest-due first, which is what this board is for
  // (what ships next), not the largest reconciliation gap. Sticky like every other control here so
  // leaving the page and coming back returns you to the view you left, not a reset one.
  const [sortKey, setSortKey] = useStickyState('grn.sortKey', 'dispatchTargetDate') as [SortKey, (v: SortKey) => void]
  const [sortDir, setSortDir] = useStickyState('grn.sortDir', 'asc') as ['asc' | 'desc', (v: 'asc' | 'desc') => void]
  const [basis, setBasis] = useStickyState('grn.basis', 'units') as [Basis, (v: Basis) => void]  // Units / Kg / ₹
  const [win, setWin] = useStickyState('grn.win', 'today') as [Win, (v: Win) => void]            // time window (dispatch date)
  // A tab's sessionStorage can still hold a preset key retired when the period picker was simplified
  // (This month/30d/90d/This FY/All → Today/Last 7 days/Next 7 days/Custom) — coerce it to the new default
  // so a pill is always shown selected instead of silently falling back to "Today" behavior with none highlighted.
  useEffect(() => { if (win !== 'today' && win !== 'd7' && win !== 'next7' && win !== 'all' && win !== 'custom') setWin('today') }, [win])
  const [customFrom, setCustomFrom] = useStickyState('grn.from')
  const [customTo, setCustomTo] = useStickyState('grn.to')
  const [closedOnly, setClosedOnly] = useStickyState('grn.closed')   // '1' = only closed POs (truer fill rate)
  const [page, setPage] = useState(1)
  const [showMoreFilters, setShowMoreFilters] = useState(false)
  // PO Received is a SECOND, independent date range from the dispatch-date "Period" window above —
  // applied client-side on the already-windowed fetch (current data volume doesn't warrant pushing a
  // second date range into the server query — see spec §5's explicit performance deferral).
  const [poRecvFrom, setPoRecvFrom] = useStickyState('grn.porecv.from')
  const [poRecvTo, setPoRecvTo] = useStickyState('grn.porecv.to')
  const [targetFrom, setTargetFrom] = useStickyState('grn.target.from')
  const [targetTo, setTargetTo] = useStickyState('grn.target.to')
  // Sticky like the rest of the controls — these are filter settings, and losing them on every visit
  // was the same annoyance as the sort resetting.
  const [poValueMin, setPoValueMin] = useStickyState('grn.poval.min')
  const [poValueMax, setPoValueMax] = useStickyState('grn.poval.max')
  const [rejectedMin, setRejectedMin] = useStickyState('grn.rej.min')
  const [fillRateMax, setFillRateMax] = useStickyState('grn.fill.max')   // "fill rate below X%" — the useful direction to filter for
  const [mlotPositiveOnlyRaw, setMlotPositiveOnlyRaw] = useStickyState('grn.mlotpos')
  const [hasRejectionsOnlyRaw, setHasRejectionsOnlyRaw] = useStickyState('grn.hasrej')
  const mlotPositiveOnly = mlotPositiveOnlyRaw === '1'
  const hasRejectionsOnly = hasRejectionsOnlyRaw === '1'
  const setMlotPositiveOnly = (v: boolean) => setMlotPositiveOnlyRaw(v ? '1' : '')
  const setHasRejectionsOnly = (v: boolean) => setHasRejectionsOnlyRaw(v ? '1' : '')
  // Multi-PO dispatch selection, keyed `po|gstin` like every other row key here. Deliberately NOT
  // sticky: a selection is a thing you act on in the next few seconds, and one restored from last
  // week's session would be acted on by mistake.
  const [picked, setPicked] = useState<string[]>([])
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [details, setDetails] = useState<Record<string, Detail | 'loading'>>({})
  const [recording, setRecording] = useState<string | null>(null)   // "po|gstin" of the row being recognised
  const [moveOpen, setMoveOpen] = useState<Record<string, { poNumber: string; clientGstin: string }>>({})   // keyed by `${receiptId}|${fileHash}` — the doc whose "move to different PO" form is open
  const [moving, setMoving] = useState<string | null>(null)   // key of the move in flight

  // Effective [from, to] window (ms) from the preset or the custom range — sent to the server so it only
  // pulls the dispatch history for the window actually shown, instead of the org's full lifetime history.
  const range = useMemo(() => {
    if (win === 'custom') return {
      from: customFrom ? new Date(customFrom + 'T00:00:00').getTime() : null,
      to: customTo ? new Date(customTo + 'T23:59:59.999').getTime() : null,
    }
    return windowRange(win, now)
  }, [win, customFrom, customTo, now])

  const loadOverview = useCallback(async () => {
    setListErr('')
    try {
      const params = new URLSearchParams()
      if (range.from != null) params.set('from', String(range.from))
      if (range.to != null) params.set('to', String(range.to))
      // Sent so the SERVER narrows to this client — it used to be a browser-side filter, which meant
      // every request paid for the whole org's POs and then discarded most of them.
      if (clientFilter) params.set('client', clientFilter)
      const qs = params.toString()
      const r = await apiGet<{ rows: OverviewRow[]; counts: Counts; moneyAccess: boolean; clients?: string[] }>(`/challans/grn-overview${qs ? `?${qs}` : ''}`)
      setOverview(r.rows)
      setMoneyAccess(r.moneyAccess)
      if (r.clients) setAllClients(r.clients)
    } catch (e) { setListErr(String((e as Error).message ?? e)) } finally { setLoaded(true) }
  }, [range.from, range.to, clientFilter])
  useEffect(() => { loadOverview() }, [loadOverview])
  // ₹ was picked before we knew this viewer is money-blind (or the role changed) — fall back to Units.
  useEffect(() => { if (!moneyAccess && basis === 'value') setBasis('units') }, [moneyAccess, basis, setBasis])

  async function toggleDetail(row: OverviewRow) {
    if (!row.grnReceiptId) return
    const id = row.grnReceiptId
    const isOpen = !open[id]
    setOpen(o => ({ ...o, [id]: isOpen }))
    if (isOpen && !details[id]) {
      setDetails(d => ({ ...d, [id]: 'loading' }))
      try {
        const detail = await apiGet<Detail>(`/challans/grn-list/${id}`)
        setDetails(d => ({ ...d, [id]: detail }))
      } catch (e) { setListErr(String((e as Error).message ?? e)); setDetails(d => { const { [id]: _drop, ...rest } = d; return rest }) }
    }
  }

  // Remove one ingested GRN document (undo a duplicate/accidental commit), then refresh.
  async function removeDoc(receiptId: string, fileHash: string) {
    if (!window.confirm('Remove this GRN document? Reconciliation for the PO will be recomputed.')) return
    try {
      await apiPost(`/challans/grn-list/${receiptId}/remove`, { fileHash })
      setDetails(d => { const { [receiptId]: _drop, ...rest } = d; return rest })
      setOpen(o => ({ ...o, [receiptId]: false }))
      await loadOverview()
    } catch (e) { setListErr(String((e as Error).message ?? e)) }
  }

  // Re-point an already-filed GRN document to a different PO (the system matched it wrong, or the
  // operator fat-fingered the PO at commit time). Keeps the document + its parsed lines; recomputes
  // reconciliation for both the old and new PO.
  async function moveDoc(receiptId: string, fileHash: string, poNumber: string, clientGstin: string) {
    const key = `${receiptId}|${fileHash}`
    if (!poNumber.trim() || !clientGstin.trim()) return
    setMoving(key); setListErr('')
    try {
      await apiPost(`/challans/grn-list/${receiptId}/move`, { fileHash, poNumber: poNumber.trim(), clientGstin: clientGstin.trim() })
      setDetails(d => { const { [receiptId]: _drop, ...rest } = d; return rest })
      setOpen(o => ({ ...o, [receiptId]: false }))
      setMoveOpen(m => { const { [key]: _drop, ...rest } = m; return rest })
      await loadOverview()
    } catch (e) {
      let msg = String((e as Error).message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'duplicate_content') msg = 'The destination PO already has a GRN with identical numbers on it — looks like a duplicate.'
        else if (j.error) msg = friendlyGrnError(j.error)
      } catch { /* raw */ }
      setListErr(msg)
    } finally { setMoving(null) }
  }

  // Recognise a forgotten dispatch: a GRN is in but no dispatch was ever recorded, so the PO reads
  // received ₹0. Records the dispatch from the PO's order lines, books AR, re-reconciles, and closes.
  async function recordDispatch(r: OverviewRow) {
    if (!window.confirm(`Record the dispatch for ${r.poNumber} from its GRN? This books the shipment + receivable and closes the PO. Use only when the goods shipped but the dispatch was never keyed in.`)) return
    setRecording(`${r.poNumber}|${r.clientGstin}`)
    setListErr('')
    try {
      await apiPost('/challans/grn-overview/record-dispatch', { poNumber: r.poNumber, clientGstin: r.clientGstin })
      await loadOverview()
    } catch (e) {
      let msg = String((e as Error).message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'has_production_job') msg = `${r.poNumber} has a completed production job that wasn't dispatched. Dispatch it from Prepare Dispatch (Dispatch → New) instead — recording it from the GRN here would leave phantom finished-goods stock.`
        else if (j.error === 'po_closed') msg = `PO ${r.poNumber} is already closed.`
        else if (j.error === 'already_dispatched' || j.error === 'already_recognised') msg = `${r.poNumber} already has a dispatch recorded.`
        else if (j.error === 'no_grn') msg = `${r.poNumber} has no received GRN — nothing to record a dispatch from.`
        else if (j.error === 'no_order') msg = `${r.poNumber} has no order lines in MFlow — add the PO order first.`
        else if (j.error) msg = j.error
      } catch { /* raw */ }
      setListErr(msg)
    } finally { setRecording(null) }
  }

  // Delete the underlying Sales Order draft and every job/task it created — irreversible, and blocked
  // server-side (409 dispatch_history_exists) once any dispatch or close-out has happened on it, which
  // is the common case for POs that show up on this page (as opposed to PoReviewPage's pre-dispatch drafts).
  async function deletePo(r: OverviewRow) {
    if (!window.confirm(`Delete Sales Order ${r.poNumber}? Any jobs it created and their progress will be permanently removed. This cannot be undone.`)) return
    setDeleting(r.draftId); setListErr('')
    try {
      await apiDelete(`/po/${r.draftId}`)
      await loadOverview()
    } catch (e) {
      let parsed: { error?: string; completedCount?: number } = {}
      try { parsed = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
      if (parsed.error === 'dispatch_history_exists') {
        setListErr(`${r.poNumber} already has a dispatch or close-out on record — it can't be deleted. Close it instead if you no longer plan to fulfil it.`)
      } else if (parsed.error === 'tasks_completed') {
        if (window.confirm(`⚠ ${parsed.completedCount} task(s) on ${r.poNumber} are already completed. Delete anyway and erase that progress?`)) {
          try { await apiDelete(`/po/${r.draftId}?force=true`); await loadOverview(); return }
          catch { setListErr(`Couldn't delete ${r.poNumber} — check the backend connection.`) }
        }
      } else {
        setListErr(`Couldn't delete ${r.poNumber} — check the backend connection.`)
      }
    } finally { setDeleting(null) }
  }

  function sortBy(k: SortKey) {
    // Reads sortDir directly rather than via a functional update — sticky setters take a value, not a fn.
    if (k === sortKey) setSortDir(sortDir === 'asc' ? 'desc' : 'asc')
    else { setSortKey(k); setSortDir('desc') }
    setPage(1)
  }

  // Dropdown options come from the SERVER's org-wide client list, not from the rows in view. Deriving
  // them from `overview` was only ever right while every client's rows were fetched — now that the query
  // narrows to one client it would leave you stuck on that client with nothing else to pick. It also
  // fixes a silent bug: a client with no POs in the current window (e.g. the FirstClub default on a day
  // it has none) used to be pruned out of the sticky filter on load, resetting it to "All clients".
  const clients = allClients
  usePruneStaleFilter(clientFilter, setClientFilter, clients, loaded)

  // A PO's fill/rejection only mean something once we have its GRN — an awaiting-GRN or not-yet-shipped PO
  // has demand but zero accepted, which would drag fill rate to 0 for no real reason. So fill rate's
  // denominator counts ONLY received POs (reconciled/discrepancy); rejection rate already divides by GRN recd.
  const hasGrn = (r: OverviewRow) => r.grnStatus === 'reconciled' || r.grnStatus === 'discrepancy'
  // Per-row fill rate: only meaningful once a GRN is in, and in the same basis the rest of the row's
  // columns are shown in — null (shown as "—") otherwise.
  const fillRateOf = (r: OverviewRow): number | null => {
    if (!hasGrn(r)) return null
    const d = tripOf(r.demand, basis)
    return d > 0 ? tripOf(r.accepted, basis) / d : null
  }

  // `scoped` = every filter EXCEPT the status chip — drives the chip counts + funnel. Time windowing
  // (dispatch date, the "Period" control) already happened server-side (loadOverview sends `range` to
  // /grn-overview), so `overview` only ever holds rows for the currently-selected window; PO Received
  // and Dispatch Target are a second, independent date dimension applied here client-side instead —
  // see the state declarations above for why (current data volume doesn't need a second server param).
  const scoped = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const recvFromMs = poRecvFrom ? new Date(poRecvFrom + 'T00:00:00').getTime() : null
    const recvToMs = poRecvTo ? new Date(poRecvTo + 'T23:59:59.999').getTime() : null
    const targetFromMs = targetFrom ? new Date(targetFrom + 'T00:00:00').getTime() : null
    const targetToMs = targetTo ? new Date(targetTo + 'T23:59:59.999').getTime() : null
    const poValMinN = poValueMin.trim() ? Number(poValueMin) : null
    const poValMaxN = poValueMax.trim() ? Number(poValueMax) : null
    const rejMinN = rejectedMin.trim() ? Number(rejectedMin) : null
    const fillMaxN = fillRateMax.trim() ? Number(fillRateMax) : null
    return overview
      .filter(r => !closedOnly || r.poStatus === 'closed')
      .filter(r => !clientFilter || (r.clientName ?? '').trim() === clientFilter)
      .filter(r => !needle || r.poNumber.toLowerCase().includes(needle) || (r.clientName ?? '').toLowerCase().includes(needle) || r.clientGstin.toLowerCase().includes(needle))
      .filter(r => recvFromMs == null || Date.parse(r.poReceivedAt) >= recvFromMs)
      .filter(r => recvToMs == null || Date.parse(r.poReceivedAt) <= recvToMs)
      .filter(r => targetFromMs == null || Date.parse(r.dispatchTargetDate) >= targetFromMs)
      .filter(r => targetToMs == null || Date.parse(r.dispatchTargetDate) <= targetToMs)
      .filter(r => poValMinN == null || tripOf(r.demand, basis) >= poValMinN)
      .filter(r => poValMaxN == null || tripOf(r.demand, basis) <= poValMaxN)
      .filter(r => rejMinN == null || tripOf(r.rejected, basis) >= rejMinN)
      .filter(r => fillMaxN == null || (fillRateOf(r) ?? Infinity) * 100 <= fillMaxN)
      .filter(r => !mlotPositiveOnly || (r.mlotTotal ?? 0) > 0)
      .filter(r => !hasRejectionsOnly || r.rejected.units > 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview, closedOnly, clientFilter, q, poRecvFrom, poRecvTo, targetFrom, targetTo, poValueMin, poValueMax, rejectedMin, fillRateMax, mlotPositiveOnly, hasRejectionsOnly, basis])

  const chipCounts = useMemo(() => ({
    all: scoped.length,
    awaiting_dispatch: scoped.filter(r => r.grnStatus === 'awaiting_dispatch').length,
    awaiting_grn: scoped.filter(r => r.grnStatus === 'awaiting_grn').length,
    discrepancy: scoped.filter(r => r.grnStatus === 'discrepancy').length,
    reconciled: scoped.filter(r => r.grnStatus === 'reconciled').length,
  }), [scoped])

  // Apply the status chip + sort for the table.
  const filtered = useMemo(() => {
    const dir = sortDir === 'asc' ? 1 : -1
    const num = (v: number | null) => v == null ? -Infinity : v
    return scoped
      .filter(r => status === 'all' || r.grnStatus === status)
      .sort((a, b) => {
        if (sortKey === 'dispatchedAt') return dir * ((a.dispatchedAt ? Date.parse(a.dispatchedAt) : -Infinity) - (b.dispatchedAt ? Date.parse(b.dispatchedAt) : -Infinity))
        if (sortKey === 'poReceivedAt') return dir * (Date.parse(a.poReceivedAt) - Date.parse(b.poReceivedAt))
        if (sortKey === 'dispatchTargetDate') return dir * (Date.parse(a.dispatchTargetDate) - Date.parse(b.dispatchTargetDate))
        if (sortKey === 'fillRate') return dir * (num(fillRateOf(a)) - num(fillRateOf(b)))
        if (sortKey === 'rejected') return dir * (tripOf(a.rejected, basis) - tripOf(b.rejected, basis))
        if (sortKey === 'poNumber') return dir * a.poNumber.localeCompare(b.poNumber)
        if (sortKey === 'clientName') return dir * (a.clientShortName ?? a.clientName ?? a.clientGstin).localeCompare(b.clientShortName ?? b.clientName ?? b.clientGstin)
        if (sortKey === 'grnStatus') return dir * (GRN_STATUS_ORDER[a.grnStatus] - GRN_STATUS_ORDER[b.grnStatus])
        return dir * (num(a[sortKey] as number | null) - num(b[sortKey] as number | null))
      })
  }, [scoped, status, sortKey, sortDir, basis])

  const quality = useMemo(() => {
    const sum = (sel: 'demand' | 'dispatched' | 'accepted' | 'damaged' | 'rejected') => filtered.reduce((a, r) => a + tripOf(r[sel], basis), 0)
    const demand = sum('demand'), dispatched = sum('dispatched'), accepted = sum('accepted'), damaged = sum('damaged'), rejected = sum('rejected')
    const delivered = accepted + damaged + rejected                          // GRN recd = all physically received
    const fillDemand = filtered.filter(hasGrn).reduce((a, r) => a + tripOf(r.demand, basis), 0)   // demand of received POs only
    // MLOT is a pure ₹ concept (money left on table) — no unit/kg equivalent, so it's summed regardless
    // of basis and the tile is only ever shown when moneyAccess is true. Rows with mlotTotal:null (no
    // GRN yet on an open PO) contribute nothing; any provisional row taints the whole sum as provisional.
    const mlotRows = filtered.filter(r => r.mlotTotal != null)
    const mlotTotal = mlotRows.reduce((a, r) => a + (r.mlotTotal ?? 0), 0)
    const mlotProvisional = mlotRows.some(r => r.mlotProvisional)
    return { fmt: fmtBasis(basis), demand, dispatched, accepted, damaged, rejected, delivered, fillDemand,
      rejRate: delivered ? rejected / delivered : null,
      acceptedRate: delivered ? accepted / delivered : null,
      fillRate: fillDemand ? accepted / fillDemand : null,                   // fill rate = accepted / demand of GRN'd POs
      mlotTotal, mlotProvisional, mlotCount: mlotRows.length }
  }, [filtered, basis])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const pageClamped = Math.min(page, totalPages)
  const visible = filtered.slice((pageClamped - 1) * PAGE_SIZE, pageClamped * PAGE_SIZE)

  // ── Multi-PO selection ───────────────────────────────────────────────────────────────────────
  // One dispatch covers ONE client. Mixing clients is always a mis-click: the goods go on different
  // lorries to different GSTINs, and the tax invoices can't share a consignment. Rather than let the
  // operator build an illegal selection and reject it at the end, the first tick locks the batch to
  // that client and every other client's checkbox goes disabled with a reason on hover. (The server
  // re-checks: the URL can be hand-edited.)
  const rowKey = (r: OverviewRow) => `${r.poNumber}|${r.clientGstin}`
  const pickedRows = useMemo(() => {
    const byKey = new Map(filtered.map(r => [rowKey(r), r]))
    return picked.map(k => byKey.get(k)).filter(Boolean) as OverviewRow[]
  }, [picked, filtered])
  // The client the batch is locked to, or null when nothing is picked yet.
  const pickedGstin = pickedRows[0]?.clientGstin ?? null
  const pickedClientName = pickedRows[0]?.clientShortName || pickedRows[0]?.clientName || pickedGstin
  // Only an open PO can be dispatched — closed ones have no Dispatch button either.
  const selectable = (r: OverviewRow) => r.poStatus === 'open' && (pickedGstin == null || r.clientGstin === pickedGstin)
  const togglePick = (r: OverviewRow) => {
    const k = rowKey(r)
    setPicked(prev => prev.includes(k) ? prev.filter(x => x !== k) : [...prev, k])
  }
  // Drop any pick that the current filters/window have taken off the table — an invisible row in the
  // batch is a dispatch the operator can no longer see or uncheck.
  useEffect(() => {
    const live = new Set(filtered.filter(r => r.poStatus === 'open').map(rowKey))
    setPicked(prev => prev.length && prev.some(k => !live.has(k)) ? prev.filter(k => live.has(k)) : prev)
  }, [filtered])
  const dispatchHref = pickedRows.length
    ? `/sales-order-dispatcher/dispatch?po=${encodeURIComponent(pickedRows.map(r => r.poNumber).join(','))}&gstin=${encodeURIComponent(pickedGstin ?? '')}`
    : ''

  const chips: { key: StatusFilter; label: string; n: number }[] = [
    { key: 'all', label: 'All', n: chipCounts.all },
    { key: 'awaiting_grn', label: 'Awaiting GRN', n: chipCounts.awaiting_grn },
    { key: 'awaiting_dispatch', label: 'Not shipped', n: chipCounts.awaiting_dispatch },
    { key: 'discrepancy', label: 'Discrepancy', n: chipCounts.discrepancy },
    { key: 'reconciled', label: 'Reconciled', n: chipCounts.reconciled },
  ]
  const winChips: { key: Win; label: string }[] = [
    { key: 'today', label: 'Today' }, { key: 'd7', label: 'Last 7 days' }, { key: 'next7', label: 'Next 7 days' },
    { key: 'all', label: 'All' }, { key: 'custom', label: 'Custom' },
  ]
  const sortArrow = (k: SortKey) => sortKey === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''
  const th = 'text-left text-[10.5px] uppercase tracking-wide font-bold text-ink-faint px-3 py-2.5'
  const thNum = 'text-right text-[10.5px] uppercase tracking-wide font-bold text-ink-faint px-3 py-2.5 cursor-pointer select-none hover:text-ink'
  const td = 'px-3 py-2.5 text-sm bg-surface backdrop-blur-lg border-t border-b border-line first:rounded-l-2xl first:border-l last:rounded-r-2xl last:border-r'

  return (
    <div className="min-h-screen max-w-[1600px] mx-auto p-4 text-ink">
      <div className="flex items-start justify-between gap-3 flex-wrap mb-1">
        <h1 className="font-display text-xl font-bold tracking-tight">Dispatcher</h1>
        <div className="flex items-center gap-2 text-sm">
          <ThemeToggle />
          <a href="/po" className={buttonClasses('ghost')}>+ Upload a new Sales Order</a>
          <a href="/upload-grn" className={buttonClasses('ghost')}>+ Upload a GRN for an existing Sales Order</a>
        </div>
      </div>
      <p className="text-xs text-ink-faint mb-3 leading-relaxed">Every PO and where its GRN stands. <b className="text-ink-soft">Awaiting GRN</b> = shipped but no GRN back yet — chase these. <b className="text-ink-soft">Not shipped</b> = ordered, not dispatched (no GRN due). Expand a received PO to see the lines parsed off each document and open the source PDF to cross-check the parse.</p>

      {/* Time window (dispatch date) */}
      <div className="flex items-center gap-2 flex-wrap mb-3">
        <span className="text-[11px] uppercase tracking-wide font-bold text-ink-faint" title="By dispatch date, or the PO's target date if not yet dispatched">Period</span>
        <SegmentedControl options={winChips.map(w => ({ value: w.key, label: w.label }))} value={win} onChange={v => { setWin(v); setPage(1) }} />
        {win === 'custom' && (
          <span className="flex items-center gap-1 text-xs text-ink-soft">
            <input type="date" value={customFrom} onChange={e => { setCustomFrom(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg" aria-label="From date" />
            <span>–</span>
            <input type="date" value={customTo} onChange={e => { setCustomTo(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg" aria-label="To date" />
          </span>
        )}
      </div>

      {/* Status chips */}
      <div className="mb-3">
        <SegmentedControl
          options={chips.map(c => ({ value: c.key, label: <>{c.label} <span className="opacity-60">{c.n}</span></> }))}
          value={status} onChange={v => { setStatus(v); setPage(1) }}
        />
      </div>

      {/* Client + search filters */}
      <div className="flex items-center gap-2 flex-wrap mb-3">
        {clients.length >= 2 && (
          <label className="flex items-center gap-1 text-xs text-ink-faint">
            Client
            <select value={clientFilter} onChange={e => { setClientFilter(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg max-w-[11rem]">
              <option value="">All clients</option>
              {clients.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        )}
        <label className="flex items-center gap-1 text-xs text-ink-faint">
          Search
          <input value={q} onChange={e => { setQ(e.target.value); setPage(1) }} placeholder="PO / client"
            className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg w-40" />
        </label>
        <label className="flex items-center gap-1.5 text-xs text-ink-faint cursor-pointer" title="Only fully-closed POs — a truer fill rate (excludes orders still in progress)">
          <input type="checkbox" checked={!!closedOnly} onChange={e => { setClosedOnly(e.target.checked ? '1' : ''); setPage(1) }} />
          Closed POs only
        </label>
        <button type="button" onClick={() => setShowMoreFilters(v => !v)}
          className="text-xs font-semibold text-accent hover:underline">
          {showMoreFilters ? '− Fewer filters' : '+ More filters'}
        </button>
      </div>

      {showMoreFilters && (
        <Card className="p-3 mb-3 flex flex-wrap items-end gap-x-5 gap-y-2">
          <label className="flex items-center gap-1 text-xs text-ink-faint">
            PO Received
            <input type="date" value={poRecvFrom} onChange={e => { setPoRecvFrom(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface" aria-label="PO Received from" />
            <span>–</span>
            <input type="date" value={poRecvTo} onChange={e => { setPoRecvTo(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface" aria-label="PO Received to" />
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">
            Dispatch Target
            <input type="date" value={targetFrom} onChange={e => { setTargetFrom(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface" aria-label="Dispatch target from" />
            <span>–</span>
            <input type="date" value={targetTo} onChange={e => { setTargetTo(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface" aria-label="Dispatch target to" />
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">
            Ordered ({basis === 'value' ? '₹' : basis})
            <input type="number" placeholder="min" value={poValueMin} onChange={e => { setPoValueMin(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface w-16" />
            <span>–</span>
            <input type="number" placeholder="max" value={poValueMax} onChange={e => { setPoValueMax(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface w-16" />
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">
            Rejected ≥ ({basis === 'value' ? '₹' : basis})
            <input type="number" placeholder="0" value={rejectedMin} onChange={e => { setRejectedMin(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface w-16" />
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">
            Fill rate &lt;
            <input type="number" placeholder="%" value={fillRateMax} onChange={e => { setFillRateMax(e.target.value); setPage(1) }}
              className="text-xs border border-line rounded-lg px-2 py-1 bg-surface w-14" />%
          </label>
          {moneyAccess && (
            <label className="flex items-center gap-1.5 text-xs text-ink-faint cursor-pointer">
              <input type="checkbox" checked={mlotPositiveOnly} onChange={e => { setMlotPositiveOnly(e.target.checked); setPage(1) }} />
              MLOT &gt; 0
            </label>
          )}
          <label className="flex items-center gap-1.5 text-xs text-ink-faint cursor-pointer">
            <input type="checkbox" checked={hasRejectionsOnly} onChange={e => { setHasRejectionsOnly(e.target.checked); setPage(1) }} />
            Has rejections
          </label>
          <button type="button"
            onClick={() => {
              setPoRecvFrom(''); setPoRecvTo(''); setTargetFrom(''); setTargetTo('')
              setPoValueMin(''); setPoValueMax(''); setRejectedMin(''); setFillRateMax('')
              setMlotPositiveOnly(false); setHasRejectionsOnly(false); setPage(1)
            }}
            className="text-xs text-ink-faint underline">Clear these</button>
        </Card>
      )}

      {/* Quality funnel — reflects the filters above (window / status / client / search). Toggle Units / Kg / ₹. */}
      <div className="flex items-center justify-between mb-2">
        <p className="text-[11px] uppercase tracking-wide font-bold text-ink-faint">Demand → Dispatched → GRN recd → Accepted (in view)</p>
        <SegmentedControl
          options={(moneyAccess ? (['units', 'kg', 'value'] as const) : (['units', 'kg'] as const)).map(b => ({ value: b, label: b === 'units' ? 'Units' : b === 'kg' ? 'Kg' : '₹' }))}
          value={basis} onChange={setBasis}
        />
      </div>
      <div className={`grid grid-cols-2 gap-2 mb-1 ${moneyAccess ? 'sm:grid-cols-6' : 'sm:grid-cols-5'}`}>
        <Card className="px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-wide text-ink-faint font-bold">Demand</p>
          <p className="font-display text-xl font-bold text-ink mt-0.5 mb-0.5">{quality.fmt(quality.demand)}</p>
          <p className="text-[11px] text-ink-faint">ordered</p>
        </Card>
        <Card className="px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-wide text-ink-faint font-bold">Dispatched</p>
          <p className="font-display text-xl font-bold text-ink mt-0.5 mb-0.5">{quality.fmt(quality.dispatched)}</p>
          <p className="text-[11px] text-ink-faint">{pct(quality.demand ? quality.dispatched / quality.demand : null)} of demand</p>
        </Card>
        <Card className="px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-wide text-ink-faint font-bold">GRN Recd</p>
          <p className="font-display text-xl font-bold text-ink mt-0.5 mb-0.5">{quality.fmt(quality.delivered)}</p>
          <p className="text-[11px] text-ink-faint">{pct(quality.demand ? quality.delivered / quality.demand : null)} of demand</p>
        </Card>
        <Card className="px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-wide text-ink-faint font-bold">Accepted</p>
          <p className="font-display text-xl font-bold text-good mt-0.5 mb-0.5">{quality.fmt(quality.accepted)}</p>
          <p className="text-[11px] text-ink-faint">fill rate {pct(quality.fillRate)}</p>
        </Card>
        <Card className="px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-wide text-ink-faint font-bold">Rejected</p>
          <p className={`font-display text-xl font-bold mt-0.5 mb-0.5 ${quality.rejected ? 'text-bad' : 'text-ink'}`}>{quality.fmt(quality.rejected)}</p>
          <p className="text-[11px] text-ink-faint">rejection rate {pct(quality.rejRate)}</p>
        </Card>
        {moneyAccess && (
          <Card className="px-3 py-2.5" title="Money left on table: ordered but never dispatched, plus dispatched but never acknowledged by a GRN. Final for closed POs; provisional (recon gap only) for open POs with a GRN already in.">
            <p className="text-[11px] uppercase tracking-wide text-ink-faint font-bold">MLOT</p>
            <p className={`font-display text-xl font-bold mt-0.5 mb-0.5 ${quality.mlotTotal ? 'text-bad' : 'text-ink'}`}>{inr(quality.mlotTotal)}</p>
            <p className="text-[11px] text-ink-faint">{quality.mlotCount ? (quality.mlotProvisional ? 'incl. provisional' : 'across ' + quality.mlotCount + ' PO' + (quality.mlotCount === 1 ? '' : 's')) : 'no data yet'}</p>
          </Card>
        )}
      </div>
      <p className="text-[11px] text-ink-faint mb-3 leading-relaxed">
        Demand = ordered (PO) · Dispatched = shipped · GRN recd/Accepted/Rejected = from the GRN. <b className="text-ink-soft">Fill rate</b> = accepted ÷ demand <i>of POs we've received a GRN for</i> (awaiting-GRN and not-shipped POs are excluded — their fill isn't known yet); <b className="text-ink-soft">rejection rate</b> = rejected ÷ GRN recd.
        {basis === 'kg' && ' Kg uses each SKU\'s pack weight; SKUs with no weight on file are excluded from the Kg figure.'}
        {basis === 'value' && ' ₹ values each unit at its PO price (GST-inclusive, same convention as Dispatched/Received/Variance/MLOT); SKUs with no price on file are excluded from the ₹ figure.'}
      </p>


      {listErr && <p className="text-sm text-bad mb-2">{listErr}</p>}

      {/* Sticky because the selection is built by scrolling: the operator must be able to see what
          they've picked, and act on it, without scrolling back to the top of a 50-row page. */}
      {pickedRows.length > 0 && (
        <div className="sticky top-2 z-20 mb-2 flex items-center justify-between flex-wrap gap-2 rounded-2xl border border-accent bg-accent-soft px-3 py-2">
          <div className="text-sm">
            <b>{pickedRows.length} PO{pickedRows.length === 1 ? '' : 's'}</b> selected
            <span className="text-ink-soft"> · {pickedClientName}</span>
            <span className="block text-[11px] text-ink-faint truncate max-w-[52rem]" title={pickedRows.map(r => r.poNumber).join(', ')}>
              {pickedRows.map(r => r.poNumber).join(', ')}
            </span>
            <span className="block text-[11px] text-ink-faint">
              {pickedRows.length === 1
                ? 'One tax invoice.'
                : `${pickedRows.length} tax invoices, one per PO, in one PDF.`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setPicked([])} className="text-xs text-ink-soft hover:text-ink underline">Clear</button>
            <Link to={dispatchHref} className={buttonClasses('primary')}>
              Dispatch {pickedRows.length} PO{pickedRows.length === 1 ? '' : 's'} together
            </Link>
          </div>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full border-separate border-spacing-y-2">
          <thead><tr>
            <th className={th}></th>
            <th className={th}></th>
            <th className={`${th} cursor-pointer select-none hover:text-ink`} onClick={() => sortBy('poNumber')}>PO{sortArrow('poNumber')}</th>
            <th className={`${th} cursor-pointer select-none hover:text-ink`} onClick={() => sortBy('clientName')}>Client{sortArrow('clientName')}</th>
            <th className={thNum} onClick={() => sortBy('poReceivedAt')} title="When this PO was entered into MFlow.">PO Received{sortArrow('poReceivedAt')}</th>
            <th className={thNum} onClick={() => sortBy('dispatchTargetDate')} title="When this PO is due to ship.">Dispatch Target{sortArrow('dispatchTargetDate')}</th>
            <th className={`${th} cursor-pointer select-none hover:text-ink`} onClick={() => sortBy('grnStatus')}>GRN{sortArrow('grnStatus')}</th>
            <th className={`${th} text-right`} title="What the client ordered on this PO">Ordered</th>
            <th className={thNum} onClick={() => sortBy('dispatchedValue')}>Dispatched{sortArrow('dispatchedValue')}</th>
            <th className={thNum} onClick={() => sortBy('receivedValue')}>Received{sortArrow('receivedValue')}</th>
            <th className={thNum} onClick={() => sortBy('variance')} title="Dispatched minus received — the value not yet acknowledged by a GRN.">Variance{sortArrow('variance')}</th>
            <th className={thNum} onClick={() => sortBy('rejected')}>Rejected{sortArrow('rejected')}</th>
            {moneyAccess && <th className={thNum} onClick={() => sortBy('mlotTotal')} title="Money left on table — final for closed POs, provisional (recon gap only) for open POs with a GRN already in.">MLOT{sortArrow('mlotTotal')}</th>}
            <th className={thNum} onClick={() => sortBy('fillRate')} title="Accepted ÷ demand, once a GRN is in.">Fill %{sortArrow('fillRate')}</th>
            <th className={`${th} text-right cursor-pointer select-none hover:text-ink`} onClick={() => sortBy('dispatchedAt')}>Dispatched On{sortArrow('dispatchedAt')}</th>
            <th className={th}></th>
          </tr></thead>
          <tbody>
            {visible.map(r => {
              const canExpand = !!r.grnReceiptId && r.grnCount > 0
              const isOpen = r.grnReceiptId ? open[r.grnReceiptId] : false
              // Ordered/Dispatched/Received/Variance all follow the Units/Kg/₹ toggle above. ₹ mode is
              // pinned to the same authoritative scalars the rest of the app (variance/AR/closeout) uses
              // — dispatched.value is always === dispatchedValue and accepted's units/kg ARE the GRN-recd
              // total (see grn-overview's `acc`) — so switching to ₹ reproduces today's numbers exactly.
              const fmt = fmtBasis(basis)
              const orderedVal = tripOf(r.demand, basis)
              const dispatchedVal = tripOf(r.dispatched, basis)
              const receivedVal = r.receivedValue == null ? null : (basis === 'value' ? r.receivedValue : tripOf(r.accepted, basis))
              const varianceVal = dispatchedVal - (receivedVal ?? 0)
              const fillFrac = fillRateOf(r)
              return (
              <Fragment key={`${r.poNumber}|${r.clientGstin}`}>
                <tr>
                  <td className={td}>
                    {canExpand
                      ? <button type="button" className="text-ink-faint hover:text-ink w-4" onClick={() => toggleDetail(r)}>{isOpen ? '▾' : '▸'}</button>
                      : <span className="text-line w-4 inline-block">·</span>}
                  </td>
                  <td className={td}>
                    {r.poStatus === 'open' && (
                      <input type="checkbox" className="align-middle accent-[var(--accent,#000)] disabled:opacity-25"
                        checked={picked.includes(rowKey(r))}
                        disabled={!selectable(r)}
                        onChange={() => togglePick(r)}
                        title={selectable(r)
                          ? 'Dispatch this PO together with others from the same client'
                          : `Already dispatching ${pickedClientName} — one client per dispatch. Clear the selection to pick this one.`} />
                    )}
                  </td>
                  <td className={`${td} font-display font-bold whitespace-nowrap`}>
                    {r.poNumber}
                    {r.grnReceiptId && r.dispatchedValue === 0 && r.accepted.units > 0 && (
                      <button type="button" disabled={recording === `${r.poNumber}|${r.clientGstin}`}
                        className="block mt-0.5 text-[11px] font-sans font-semibold text-accent hover:underline disabled:text-ink-faint"
                        title="A GRN is in but no dispatch was recorded — record it from the PO's order lines, book the receivable, and close the PO."
                        onClick={() => recordDispatch(r)}>
                        {recording === `${r.poNumber}|${r.clientGstin}` ? 'recording…' : '⤵ record dispatch from GRN'}
                      </button>
                    )}
                    {canDelete && (
                      <button type="button" disabled={deleting === r.draftId}
                        className="block mt-0.5 text-[11px] font-sans font-semibold text-bad hover:underline disabled:text-ink-faint"
                        title="Delete this Sales Order and every job/task it created."
                        onClick={() => deletePo(r)}>
                        {deleting === r.draftId ? 'deleting…' : '✕ delete PO + jobs'}
                      </button>
                    )}
                  </td>
                  <td className={`${td} max-w-[8rem]`} title={r.clientName ?? undefined}>
                    <span className="flex items-center gap-2">
                      <Avatar name={r.clientShortName ?? r.clientName ?? r.clientGstin} />
                      {/* No short name set in Client Setup → first word of the legal name (e.g. "MOKSH" off
                          "MOKSH ENTERPRISES PRIVATE LIMITED"), never the full name — that's the exact space
                          this column exists to save, so Dispatch stays visible without a configured short name. */}
                      <span className="truncate text-ink-soft">{r.clientShortName || r.clientName?.split(/\s+/)[0] || r.clientGstin}</span>
                    </span>
                  </td>
                  <td className={`${td} text-right text-ink-faint`}>{fmtDate(r.poReceivedAt)}</td>
                  <td className={`${td} text-right text-ink-faint`}>{fmtDate(r.dispatchTargetDate)}</td>
                  <td className={td}>
                    <Badge tone={grnBadge[r.grnStatus].tone}>{grnBadge[r.grnStatus].label}</Badge>
                    {r.grnCount > 1 && <span className="text-[11px] text-ink-faint ml-1">×{r.grnCount}</span>}
                  </td>
                  <td className={`${td} text-right text-ink-faint`}>{fmt(orderedVal)}</td>
                  <td className={`${td} text-right`}>{fmt(dispatchedVal)}</td>
                  <td className={`${td} text-right`}>{receivedVal == null ? '—' : fmt(receivedVal)}</td>
                  <td className={`${td} text-right ${r.variance ? (r.grnStatus === 'awaiting_grn' || r.grnStatus === 'awaiting_dispatch' ? 'text-warn' : 'text-bad') : 'text-ink-faint'}`}>{fmt(varianceVal)}</td>
                  <td className={`${td} text-right ${r.rejected.units ? 'text-bad' : 'text-ink-faint'}`}>{fmt(tripOf(r.rejected, basis))}</td>
                  {moneyAccess && (
                    <td className={`${td} text-right ${r.mlotTotal ? 'text-bad' : 'text-ink-faint'}`}>
                      {inr(r.mlotTotal)}{r.mlotProvisional && r.mlotTotal != null && <span className="text-[10px] text-warn ml-0.5" title="Provisional — this PO is still open, so the dispatch gap could still close.">*</span>}
                    </td>
                  )}
                  <td className={`${td} text-right`}><FillRing pct={fillFrac == null ? null : fillFrac * 100} label={pct(fillFrac)} /></td>
                  <td className={`${td} text-right text-ink-faint`}>{fmtDate(r.dispatchedAt)}</td>
                  <td className={`${td} text-right`}>
                    {r.poStatus === 'open' && (
                      <Link to={`/sales-order-dispatcher/dispatch?po=${encodeURIComponent(r.poNumber)}&gstin=${encodeURIComponent(r.clientGstin)}`}
                        className={buttonClasses('primary')}>
                        Dispatch
                      </Link>
                    )}
                  </td>
                </tr>
                {isOpen && r.grnReceiptId && (
                  <tr>
                    <td></td>
                    {/* 16 columns with money access, 15 without; one is taken by the empty cell above,
                        so the expansion spans the remaining 15/14. (It used to span one too many —
                        harmless, since browsers clamp an over-long colSpan, but wrong.) */}
                    <td colSpan={moneyAccess ? 15 : 14} className="px-3 py-1">
                      {details[r.grnReceiptId] === 'loading' || !details[r.grnReceiptId]
                        ? <span className="text-sm text-ink-faint">Loading…</span>
                        : (details[r.grnReceiptId] as Detail).grns.length === 0
                          ? <span className="text-sm text-ink-faint">No parsed documents on this receipt.</span>
                          : <div className="space-y-3">
                              {(details[r.grnReceiptId] as Detail).grns.map((g, gi) => {
                                const moveKey = `${r.grnReceiptId}|${g.fileHash}`
                                const move = moveOpen[moveKey]
                                return (
                                <Card key={gi} className="p-2.5">
                                  <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                                    <span className="text-xs text-ink-faint">
                                      <span className={`px-1.5 py-0.5 rounded-full text-[11px] font-semibold mr-1 ${g.source === 'inbound_email' ? 'bg-accent-soft text-accent-ink' : 'bg-line-soft text-ink-faint'}`}>
                                        {g.source === 'inbound_email' ? 'email' : 'upload'}
                                      </span>
                                      {fmtDateTime(g.uploadedAt)}
                                      {g.uploadedByName ? ` · ${g.uploadedByName}` : ''}
                                      {g.sourceEmailFrom ? ` · ${g.sourceEmailFrom}` : ''}
                                      {g.parsedPoNumber ? ` · parsed PO ${g.parsedPoNumber}` : ''}
                                    </span>
                                    <span className="flex items-center gap-2">
                                      {g.fileUrl
                                        ? <a href={g.fileUrl} target="_blank" rel="noreferrer" className="text-xs font-semibold text-accent hover:underline">View source PDF ↗</a>
                                        : <span className="text-xs text-ink-faint">no file</span>}
                                      {r.grnReceiptId && !move && (
                                        <button type="button" className="text-xs font-semibold text-accent hover:underline"
                                          title="Filed against the wrong PO? Move this document (with its parsed lines) to the correct one."
                                          onClick={() => setMoveOpen(m => ({ ...m, [moveKey]: { poNumber: '', clientGstin: r.clientGstin } }))}>
                                          Move to different PO
                                        </button>
                                      )}
                                      {r.grnReceiptId && <button type="button" onClick={() => removeDoc(r.grnReceiptId!, g.fileHash)}
                                        className="text-xs font-semibold text-bad hover:underline">Remove</button>}
                                    </span>
                                  </div>
                                  {move && (
                                    <div className="flex items-center gap-1 mb-2 bg-accent-soft border border-line rounded-lg px-2 py-1.5">
                                      <input className="border border-line rounded px-1 py-0.5 text-sm w-32 bg-surface" placeholder="Correct PO number" value={move.poNumber}
                                        onChange={e => setMoveOpen(m => ({ ...m, [moveKey]: { ...m[moveKey], poNumber: e.target.value } }))} />
                                      <input className="border border-line rounded px-1 py-0.5 text-sm w-32 bg-surface" placeholder="Client GSTIN" value={move.clientGstin}
                                        onChange={e => setMoveOpen(m => ({ ...m, [moveKey]: { ...m[moveKey], clientGstin: e.target.value } }))} />
                                      <button type="button" disabled={moving === moveKey || !move.poNumber.trim() || !move.clientGstin.trim()}
                                        className={buttonClasses('primary', 'disabled:opacity-50')}
                                        onClick={() => moveDoc(r.grnReceiptId!, g.fileHash, move.poNumber, move.clientGstin)}>
                                        {moving === moveKey ? 'Moving…' : 'Move'}
                                      </button>
                                      <button type="button" disabled={moving === moveKey} className="text-xs text-ink-faint hover:text-ink-soft"
                                        onClick={() => setMoveOpen(m => { const { [moveKey]: _drop, ...rest } = m; return rest })}>
                                        Cancel
                                      </button>
                                    </div>
                                  )}
                                  {g.parsedLines.length === 0
                                    ? <p className="text-xs text-ink-faint">No lines parsed.</p>
                                    : <table className="w-full">
                                        <thead><tr>
                                          <th className="text-left text-[11px] font-bold uppercase tracking-wide text-ink-faint px-2 py-1">SKU</th>
                                          <th className="text-left text-[11px] font-bold uppercase tracking-wide text-ink-faint px-2 py-1">Batch</th>
                                          <th className="text-right text-[11px] font-bold uppercase tracking-wide text-ink-faint px-2 py-1">Received</th>
                                          <th className="text-right text-[11px] font-bold uppercase tracking-wide text-ink-faint px-2 py-1">Damaged</th>
                                          <th className="text-right text-[11px] font-bold uppercase tracking-wide text-ink-faint px-2 py-1">Rejected</th>
                                        </tr></thead>
                                        <tbody>
                                          {g.parsedLines.map((l, li) => (
                                            <tr key={li} className="border-t border-line-soft">
                                              <td className="px-2 py-1 text-sm">{l.clientSku}</td>
                                              <td className="px-2 py-1 text-sm text-ink-faint">{l.batchCode ?? '—'}</td>
                                              <td className="px-2 py-1 text-sm text-right">{l.receivedQty}</td>
                                              <td className="px-2 py-1 text-sm text-right">{l.damagedQty ?? '—'}</td>
                                              <td className="px-2 py-1 text-sm text-right">{l.rejectedQty ?? '—'}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>}
                                </Card>
                                )
                              })}
                            </div>}
                    </td>
                  </tr>
                )}
              </Fragment>
              )
            })}
            {loaded && visible.length === 0 && <tr><td colSpan={moneyAccess ? 15 : 14} className="px-3 py-3 text-sm text-ink-faint">No POs match the current filters.</td></tr>}
            {!loaded && <tr><td colSpan={moneyAccess ? 15 : 14} className="px-3 py-3 text-sm text-ink-faint">Loading…</td></tr>}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 mt-3 text-sm">
          <button disabled={pageClamped <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}
            className={buttonClasses('ghost')}>Prev</button>
          <span className="text-ink-soft">Page {pageClamped} / {totalPages} · {filtered.length} POs</span>
          <button disabled={pageClamped >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}
            className={buttonClasses('ghost')}>Next</button>
        </div>
      )}
    </div>
  )
}
