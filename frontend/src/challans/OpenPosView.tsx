import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import ClientMultiSelect from '../ui/ClientMultiSelect'
import { useStickyState } from '../hooks/useStickyState'
import Badge from '../ui/Badge'
import { plannerBadge, type OpenPo } from './openPos'
import SegmentedControl from '../ui/SegmentedControl'
import { buttonClasses } from '../ui/Button'
import CancelShippedChoice, { needsChoice, type ShippedSkip } from '../planner/CancelShippedChoice'

// ── Open POs: the one place a PO is closed (Tahsin 2026-10-18) ────────────────────────────────
// No date closes a PO any more — only shipping every unit, or a person here. Needs closing = open POs past their
// target (or undated, or fully shipped but still open); All open = every open PO, so a stray one shows up even when
// the planner ignores it. "In plan" says, per PO, whether the Task Planner counts it (server: services/openPoBook).
interface ClosedPo {
  poNumber: string; clientGstin: string; client: string; closedAt: string; note: string | null; closedBy: string | null
  orderedUnits: number; shippedUnits: number; draftId: string | null
}
type Tab = 'needs' | 'open' | 'closed'

const n = (x: number) => x.toLocaleString('en-IN')
const kgTxt = (x: number) => `${x.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`
const day = (k: string | null) => k ? new Date(`${k}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—'
const keyOf = (r: { poNumber: string; clientGstin: string }) => `${r.poNumber}|${r.clientGstin}`

const fetchBoth = () => Promise.all([
  apiGet<{ rows: OpenPo[]; reasons: string[] }>('/challans/open-pos'),
  apiGet<{ rows: ClosedPo[] }>('/challans/closed-pos'),
])

type SortKey = 'client' | 'target' | 'expiry' | 'shipped' | 'left'
// Dates are 'YYYY-MM-DD' keys, so they compare as strings; a missing date sorts last either way.
function sortCmp(a: OpenPo, b: OpenPo, key: SortKey, dir: 1 | -1): number {
  const date = (x: string | null, y: string | null) => x === y ? 0 : x == null ? 1 : y == null ? -1 : dir * x.localeCompare(y)
  switch (key) {
    case 'client': return dir * a.client.localeCompare(b.client)
    case 'target': return date(a.target, b.target)
    case 'expiry': return date(a.expiry, b.expiry)
    case 'shipped': return dir * ((a.orderedUnits ? a.shippedUnits / a.orderedUnits : 0) - (b.orderedUnits ? b.shippedUnits / b.orderedUnits : 0))
    case 'left': return dir * (a.remainingUnits - b.remainingUnits)
  }
}

export default function OpenPosView({ initialQuery = '' }: { initialQuery?: string }) {
  const [tab, setTab] = useStickyState('openpos.tab', 'needs') as [Tab, (v: Tab) => void]
  const [rows, setRows] = useState<OpenPo[] | null>(null)
  const [closedRows, setClosedRows] = useState<ClosedPo[] | null>(null)
  const [reasons, setReasons] = useState<string[]>([])
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const [client, setClient] = useState<string[]>([])   // several can be ticked; none = all
  const [q, setQ] = useState(initialQuery)
  const [picked, setPicked] = useState<string[]>([])
  const [reason, setReason] = useState('')
  const [choose, setChoose] = useState<{ skips: ShippedSkip[]; reason: string } | null>(null)
  const [note, setNote] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [reopenAsk, setReopenAsk] = useState<string | null>(null)
  // Header sort; none = each tab's own order (Needs closing: longest overdue first; All open: soonest target).
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null)

  const apply = useCallback(([o, c]: [{ rows: OpenPo[]; reasons: string[] }, { rows: ClosedPo[] }]) => {
    setRows(o.rows); setReasons(o.reasons); setClosedRows(c.rows); setErr('')
  }, [])
  const load = useCallback(() => fetchBoth().then(apply, () => setErr('Could not load the open POs.')), [apply])
  useEffect(() => {
    let live = true
    fetchBoth().then(r => { if (live) apply(r) }, () => { if (live) setErr('Could not load the open POs.') })
    return () => { live = false }
  }, [apply])

  const needs = (r: OpenPo) => r.planner !== 'due'
  const clients = useMemo(() => [...new Set([...(rows ?? []).map(r => r.client), ...(closedRows ?? []).map(r => r.client)])].sort(), [rows, closedRows])
  const match = useCallback((r: { poNumber: string; client: string; runLabel?: string }) => {
    const needle = q.trim().toLowerCase()
    return (!client.length || client.includes(r.client)) && (!needle || r.poNumber.toLowerCase().includes(needle) || r.client.toLowerCase().includes(needle) || (r.runLabel ?? '').toLowerCase().includes(needle))
  }, [client, q])
  const shown = useMemo(() => {
    const base = (rows ?? []).filter(r => (tab === 'needs' ? needs(r) : true) && match(r))
    // Needs closing: the longest-overdue first. All open: soonest target first (server order).
    if (sort) return [...base].sort((a, b) => sortCmp(a, b, sort.key, sort.dir) || a.poNumber.localeCompare(b.poNumber))
    return tab === 'needs' ? [...base].sort((a, b) => (b.daysLate ?? 9999) - (a.daysLate ?? 9999) || a.poNumber.localeCompare(b.poNumber)) : base
  }, [rows, tab, match, sort])
  // First click sorts ascending, second descending, third goes back to the tab's own order.
  const sortBy = (key: SortKey) => setSort(cur => !cur || cur.key !== key ? { key, dir: 1 } : cur.dir === 1 ? { key, dir: -1 } : null)
  const sortTh = (key: SortKey, label: string, extra = '', title?: string) => (
    <th className={`${th} ${extra} cursor-pointer select-none hover:text-ink`} title={title} onClick={() => sortBy(key)}>
      {label}{sort?.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
    </th>
  )
  const shownClosed = useMemo(() => (closedRows ?? []).filter(match), [closedRows, match])

  // Only rows on screen are ever acted on: a picked row hidden by a filter must not be closed unseen.
  const pickedRows = shown.filter(r => picked.includes(keyOf(r)))
  // Any change to what is picked, or why, asks for confirmation again.
  const pick = (next: string[]) => { setPicked(next); setConfirming(false) }
  const shortUnits = pickedRows.reduce((a, r) => a + r.remainingUnits, 0)
  const toggle = (r: OpenPo) => pick(picked.includes(keyOf(r)) ? picked.filter(k => k !== keyOf(r)) : [...picked, keyOf(r)])
  const allPicked = shown.length > 0 && shown.every(r => picked.includes(keyOf(r)))

  async function closeSelected() {
    if (!reason || !pickedRows.length) return
    if (!confirming) { setConfirming(true); return }
    setBusy(true); setErr(''); setMsg('')
    try {
      const fullReason = note.trim() ? `${reason} — ${note.trim()}` : reason
      const r = await apiPost<{ closed: string[]; skipped: ShippedSkip[] }>('/challans/close-pos', {
        reason: fullReason, pos: pickedRows.map(p => ({ poNumber: p.poNumber, clientGstin: p.clientGstin })),
      })
      // A cancel on a PO that already shipped some of it waits for the keep / delete choice (CancelShippedChoice).
      const ask = r.skipped.filter(needsChoice)
      const other = r.skipped.filter(s => !needsChoice(s))
      if (ask.length) setChoose({ skips: ask, reason: fullReason })
      setMsg(`Closed ${r.closed.length} PO${r.closed.length === 1 ? '' : 's'}${other.length ? ` · ${other.length} skipped (${other.map(s => `${s.poNumber}: ${s.reason === 'already_closed' ? 'already closed' : 'not found'}`).join(', ')})` : ''}${ask.length ? ` · ${ask.length} already shipped some — choose below` : ''}.`)
      pick([]); setNote('')
      await load()
    } catch { setErr('Closing failed — nothing shown as closed was changed. Try again.') } finally { setBusy(false) }
  }

  async function reopen(r: ClosedPo) {
    const k = keyOf(r)
    if (reopenAsk !== k) { setReopenAsk(k); return }
    setBusy(true); setErr(''); setMsg('')
    try {
      await apiPost('/challans/reopen-po', { poNumber: r.poNumber, clientGstin: r.clientGstin })
      setMsg(`Reopened ${r.poNumber}.`)
      setReopenAsk(null)
      await load()
    } catch { setErr(`Could not reopen ${r.poNumber}.`) } finally { setBusy(false) }
  }

  // Tab counts follow the client / search filter, like the table under them.
  const matching = (rows ?? []).filter(match)
  const needsCount = matching.filter(needs).length
  // Pinned to the top of the table's scroll box, so the headings stay visible while scrolling.
  const th = 'sticky top-0 z-10 bg-surface-solid text-left text-[10.5px] uppercase tracking-wide font-bold text-ink-faint px-2.5 py-2'
  const td = 'px-2.5 py-2 text-sm border-t border-line-soft align-top'

  return (
    <section className="flex flex-col gap-3">
      <p className="text-xs text-ink-faint leading-relaxed max-w-4xl">
        A PO closes on its own only when every ordered unit has shipped. Everything else is closed here, by a person.
        <b className="text-ink-soft"> Needs closing</b> lists open POs past their dispatch target (plus undated ones and ones fully shipped but still open), most overdue first.
        <b className="text-ink-soft"> In plan</b> says whether the Task Planner counts the PO's remaining units — a PO it ignores can still be open here.
      </p>

      <div className="flex items-center gap-2 flex-wrap">
        <SegmentedControl value={tab} onChange={v => { setTab(v); pick([]) }} options={[
          { value: 'needs', label: `Needs closing${rows ? ` (${needsCount})` : ''}` },
          { value: 'open', label: `All open${rows ? ` (${matching.length})` : ''}` },
          { value: 'closed', label: 'Recently closed' },
        ]} />
        {clients.length >= 2 && (
          <ClientMultiSelect clients={clients} value={client} onChange={setClient}
            className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg" />
        )}
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search PO / client" aria-label="Search"
          className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg w-44" />
      </div>

      {err && <p className="text-sm text-bad">{err}</p>}
      {msg && <p className="text-sm text-good">{msg}</p>}
      {choose && <CancelShippedChoice skips={choose.skips} reason={choose.reason}
        onDone={(text, done) => { setChoose(c => { const left = c ? c.skips.filter(x => x !== done) : []; return c && left.length ? { ...c, skips: left } : null }); setMsg(text); void load() }}
        onCancel={() => setChoose(null)} />}

      {tab !== 'closed' && pickedRows.length > 0 && (
        <div className="sticky top-2 z-20 flex flex-wrap items-center gap-2 rounded-2xl border border-accent bg-accent-soft px-3 py-2 text-sm">
          <b>{pickedRows.length} PO{pickedRows.length === 1 ? '' : 's'} selected</b>
          <span className="text-ink-soft">· {n(shortUnits)} units not shipped will be recorded as short</span>
          <select value={reason} onChange={e => { setReason(e.target.value); setConfirming(false) }} aria-label="Close reason"
            className="text-xs border border-line rounded-lg px-2 py-1 bg-surface">
            <option value="">Reason…</option>
            {reasons.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)" maxLength={200}
            className="text-xs border border-line rounded-lg px-2 py-1 bg-surface w-48" />
          <button type="button" disabled={!reason || busy} onClick={() => void closeSelected()}
            className={buttonClasses(confirming ? 'primary' : 'ghost', 'disabled:opacity-50')}>
            {busy ? 'Closing…' : confirming ? `Confirm: close ${pickedRows.length}` : `Close ${pickedRows.length} PO${pickedRows.length === 1 ? '' : 's'}`}
          </button>
          <button type="button" onClick={() => pick([])} className="text-xs text-ink-soft hover:text-ink underline">Clear</button>
        </div>
      )}

      {tab !== 'closed' && (
        <div className="overflow-auto max-h-[calc(100dvh-7rem)] rounded-2xl border border-line bg-surface">
          <table className="w-full tabular-nums">
            <thead><tr>
              <th className={th}><input type="checkbox" aria-label="Select all shown" checked={allPicked} onChange={() => pick(allPicked ? [] : shown.map(keyOf))} /></th>
              <th className={th}>PO</th>{sortTh('client', 'Client')}{sortTh('target', 'Target')}
              {sortTh('expiry', 'Expiry', '', "The order's expiry date. The planner keeps a late PO until this date.")}
              {sortTh('shipped', 'Shipped', 'text-right', 'Sorts by the share of the order shipped')}{sortTh('left', 'Left', 'text-right', 'Sorts by units left')}
              <th className={th}>In plan?</th><th className={th}></th>
            </tr></thead>
            <tbody>
              {shown.map(r => {
                const k = keyOf(r), b = plannerBadge(r)
                const pct = r.orderedUnits ? Math.round((r.shippedUnits / r.orderedUnits) * 100) : 0
                return (
                  // draftId too: one PO can sit in two Sales Orders, and a repeated key duplicates rows on re-sort.
                  <Fragment key={`${r.draftId}|${k}`}>
                    <tr>
                      <td className={td}><input type="checkbox" aria-label={`Select ${r.poNumber}`} checked={picked.includes(k)} onChange={() => toggle(r)} /></td>
                      <td className={`${td} whitespace-nowrap`}>
                        <span className="font-display font-bold">{r.poNumber}</span>
                        {r.runLabel !== r.poNumber && <span className="block text-[11px] text-ink-faint max-w-[16rem] truncate" title={r.runLabel}>in run {r.runLabel}</span>}
                      </td>
                      <td className={`${td} text-ink-soft`}>{r.client}</td>
                      <td className={`${td} whitespace-nowrap`}>
                        {day(r.target)}
                        {r.daysLate != null && <span className="block text-[11px] text-bad">{r.daysLate} day{r.daysLate === 1 ? '' : 's'} late</span>}
                      </td>
                      <td className={`${td} whitespace-nowrap text-ink-soft`}>
                        {day(r.expiry)}
                        {r.poExpiry && r.poExpiry !== r.expiry && <span className="block text-[11px] text-ink-faint" title="The expiry printed on this PO (the client may have extended it).">PO says {day(r.poExpiry)}</span>}
                      </td>
                      <td className={`${td} text-right whitespace-nowrap`}>{n(r.shippedUnits)} of {n(r.orderedUnits)} <span className="text-ink-faint">({pct}%)</span></td>
                      <td className={`${td} text-right whitespace-nowrap`}>
                        {n(r.remainingUnits)} units
                        <span className="block text-[11px] text-ink-faint">{kgTxt(r.remainingKg)}{r.unsizedUnits ? ` + ${n(r.unsizedUnits)} unsized` : ''}</span>
                      </td>
                      <td className={td}><span title={b.title}><Badge tone={b.tone}>{b.label}</Badge></span></td>
                      <td className={`${td} text-right whitespace-nowrap`}>
                        {r.lines.length > 0 && (
                          <button type="button" className="text-[11px] font-semibold text-accent hover:underline mr-2" onClick={() => setExpanded(e => ({ ...e, [k]: !e[k] }))}>
                            {expanded[k] ? 'Hide items' : `${r.lines.length} item${r.lines.length === 1 ? '' : 's'}`}
                          </button>
                        )}
                        <button type="button" className="text-[11px] font-semibold text-bad hover:underline mr-2" onClick={() => pick([k])}>Close…</button>
                        {/* The client's PO PDF (Tahsin 2026-11-18). Files are kept 30 days; after that, the PO's details page. */}
                        {r.poFileUrl
                          ? <a href={r.poFileUrl} target="_blank" rel="noreferrer" className="text-[11px] font-semibold text-accent hover:underline" title="The PO as the client sent it">Open PO ↗</a>
                          : <Link to={`/po/review/${r.draftId}`} className="text-[11px] font-semibold text-accent hover:underline"
                              title={r.poFileRemoved ? 'PO files are kept 30 days — this one is gone, so this opens the PO details' : 'No PO file was kept for this PO — this opens the PO details'}>PO details</Link>}
                      </td>
                    </tr>
                    {expanded[k] && (
                      <tr><td></td><td colSpan={8} className="px-2.5 pb-2">
                        <table className="text-xs tabular-nums">
                          <tbody>
                            {r.lines.map(l => (
                              <tr key={l.clientSku}>
                                <td className="pr-4 py-0.5 text-ink-soft">{l.label ?? l.clientSku}</td>
                                <td className="pr-4 py-0.5 font-mono text-ink-faint">{l.clientSku}</td>
                                <td className="pr-4 py-0.5 text-right">{n(l.remainingUnits)} left</td>
                                <td className="py-0.5 text-right text-ink-faint">{l.remainingKg == null ? 'no pack size' : kgTxt(l.remainingKg)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td></tr>
                    )}
                  </Fragment>
                )
              })}
              {rows && shown.length === 0 && <tr><td colSpan={9} className={`${td} text-ink-faint`}>{tab === 'needs' ? 'Nothing needs closing.' : 'No open POs match.'}</td></tr>}
              {!rows && !err && <tr><td colSpan={9} className={`${td} text-ink-faint`}>Loading…</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'closed' && (
        <div className="overflow-auto max-h-[calc(100dvh-7rem)] rounded-2xl border border-line bg-surface">
          <table className="w-full tabular-nums">
            <thead><tr>
              <th className={th}>PO</th><th className={th}>Client</th><th className={th}>Closed</th><th className={th}>By</th>
              <th className={th}>Reason</th><th className={`${th} text-right`}>Shipped</th><th className={th}></th>
            </tr></thead>
            <tbody>
              {shownClosed.map(r => {
                const k = keyOf(r)
                return (
                  <tr key={k}>
                    <td className={`${td} font-display font-bold whitespace-nowrap`}>{r.poNumber}</td>
                    <td className={`${td} text-ink-soft`}>{r.client}</td>
                    <td className={`${td} whitespace-nowrap`}>{new Date(r.closedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                    <td className={`${td} text-ink-soft`} title={r.closedBy === 'system' ? 'MFlow closed it itself: every ordered unit had shipped.' : r.closedBy ? undefined : 'Closed before MFlow recorded who closes a PO (e.g. the 18 Oct bulk close).'}>
                      {r.closedBy === 'system' ? 'MFlow (fully shipped)' : r.closedBy ?? '—'}
                    </td>
                    <td className={`${td} text-ink-soft max-w-[22rem]`}>{r.note ?? (r.shippedUnits >= r.orderedUnits ? 'Fully shipped' : '—')}</td>
                    <td className={`${td} text-right whitespace-nowrap`}>{n(r.shippedUnits)} of {n(r.orderedUnits)}</td>
                    <td className={`${td} text-right whitespace-nowrap`}>
                      <button type="button" disabled={busy} onClick={() => void reopen(r)}
                        className={buttonClasses(reopenAsk === k ? 'primary' : 'ghost', 'disabled:opacity-50')}>
                        {reopenAsk === k ? 'Confirm reopen' : 'Reopen'}
                      </button>
                    </td>
                  </tr>
                )
              })}
              {closedRows && shownClosed.length === 0 && <tr><td colSpan={7} className={`${td} text-ink-faint`}>No POs closed in the last 30 days match.</td></tr>}
              {!closedRows && !err && <tr><td colSpan={7} className={`${td} text-ink-faint`}>Loading…</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
