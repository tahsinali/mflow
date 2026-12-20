import { useCallback, useEffect, useMemo, useState } from 'react'
import { useReadOnly } from '../auth/AuthContext'
import {
  fetchCashflow, fetchReceivables, fetchPayables, settleEntry, unsettleEntry, setOpeningBalance,
  type Cashflow, type CashflowWeek, type AccountEntryRow,
} from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const fmtDate = (s?: string | null) => s ? new Date(s).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—'
const num = (n: number) => (Number(n) || 0).toLocaleString('en-IN')

// The dispatch reference line under an invoice's child entry: real dispatch context (date + quantity)
// and the customer PO numbers the shipment fulfilled. Falls back to source.ref (the challan number).
function dispatchRef(e: AccountEntryRow): string {
  const d = e.dispatch
  if (d) {
    const qty: string[] = []
    if (d.units) qty.push(`${num(d.units)} units`)
    if (d.weightKg) qty.push(`${num(d.weightKg)} kg`)
    else if (d.cartons) qty.push(`${num(d.cartons)} cartons`)
    const parts = [
      d.dispatchedAt ? `Dispatched ${fmtDate(d.dispatchedAt)}${d.dispatchDateAssumed ? ' (invoice date — no dispatch date recorded)' : ''}` : null,
      qty.length ? qty.join(', ') : null,
      d.poNumbers.length ? `PO ${d.poNumbers.join(', ')}` : null,
    ].filter(Boolean)
    if (parts.length) return parts.join(' · ')
  }
  return e.source?.ref ?? '—'
}
// The reference line for a single (non-invoice) row — payables, GRN credits, or unbilled dispatches.
function entryRef(e: AccountEntryRow): string {
  return e.type === 'receivable' && e.dispatch ? dispatchRef(e) : (e.source?.ref ?? '—')
}
const weekLabel = (iso: string) => {
  const d = new Date(iso)
  const now = new Date()
  const startOfWeek = new Date(now); startOfWeek.setDate(now.getDate() - ((now.getDay() + 6) % 7)); startOfWeek.setHours(0, 0, 0, 0)
  if (d.getTime() <= startOfWeek.getTime()) return 'This week'
  return `Week of ${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}`
}

const startOfTodayLocal = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d }
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

// Date filter value: 'all' | 'overdue' | 'custom', or a specific week bucket's start (the ISO
// weekStart from the summary timeline — so the dropdown options mirror that table row-for-row).
type DateFilter = string

// A rendered list row: either one ledger entry, or several dispatch receivables consolidated under one
// external invoice number. `children` holds the underlying entries (one for a single row).
interface DisplayRow {
  key: string
  isGroup: boolean
  invoiceNo?: string
  party: string
  amount: number
  expected: number | null  // what should still come in on the open part; null = not worked out, use amount
  dueDate: string | null   // invoice due = LATEST dispatch + terms (order fully dispatched)
  agreedDueDate: string | null   // the agreed-terms date, when dueDate is an expected date instead
  overdue: boolean         // outstanding and that latest-dispatch due date has passed
  fullySettled: boolean
  hasCommitted: boolean
  grnCredit: boolean
  creditNote: boolean
  children: AccountEntryRow[]
}

// What should still come in on the open entries, when the server worked it out for any of them.
const expectedOf = (es: AccountEntryRow[]): number | null => {
  const open = es.filter(e => e.status === 'open')
  return open.some(e => e.expectedAmount != null) ? open.reduce((s, e) => s + (e.expectedAmount ?? e.amount ?? 0), 0) : null
}

const isOverdue = (e: AccountEntryRow, startOfToday: Date) =>
  e.status === 'open' && e.expectedAmount !== 0 && !!e.dueDate && new Date(e.dueDate) < startOfToday

// Build display rows: receivables consolidate by external invoice no (dispatches sharing an invoice
// collapse into one row, summed); everything without an invoice no — payables, GRN credits, unbilled
// dispatches — stays one row per entry.
function buildRows(entries: AccountEntryRow[], tab: 'receivable' | 'payable', startOfToday: Date): DisplayRow[] {
  const rows: DisplayRow[] = []
  const groups = new Map<string, AccountEntryRow[]>()

  for (const e of entries) {
    const inv = tab === 'receivable' ? (e.dispatch?.invoiceNo || '') : ''
    if (inv) {
      const arr = groups.get(inv) ?? []
      arr.push(e); groups.set(inv, arr)
    } else {
      rows.push(singleRow(e, startOfToday))
    }
  }

  for (const [invoiceNo, children] of groups) {
    if (children.length === 1) { rows.push(singleRow(children[0], startOfToday, invoiceNo)); continue }
    // The invoice is collectible once the order is fully dispatched, so its due date is the LATEST
    // dispatch + client terms (all children share the client → same terms). Overdue = still owed and
    // that final due date has passed.
    const dues = children.map(c => c.dueDate ? new Date(c.dueDate).getTime() : null).filter((t): t is number => t != null)
    const latest = dues.length ? new Date(Math.max(...dues)).toISOString() : null
    const agreed = children.map(c => c.agreedDueDate ? new Date(c.agreedDueDate).getTime() : null).filter((t): t is number => t != null)
    const fullySettled = children.every(c => c.status === 'settled')
    rows.push({
      key: `inv:${invoiceNo}`, isGroup: true, invoiceNo,
      party: children.find(c => c.party?.name)?.party?.name || '—',
      amount: children.reduce((s, c) => s + (c.amount || 0), 0),
      expected: expectedOf(children),
      dueDate: latest,
      agreedDueDate: agreed.length ? new Date(Math.max(...agreed)).toISOString() : null,
      overdue: !fullySettled && expectedOf(children) !== 0 && !!latest && new Date(latest) < startOfToday,
      fullySettled,
      hasCommitted: false,
      grnCredit: false,
      creditNote: false,
      children,
    })
  }
  return rows
}

function singleRow(e: AccountEntryRow, startOfToday: Date, invoiceNo?: string): DisplayRow {
  return {
    key: e._id, isGroup: false, invoiceNo,
    party: e.party?.name || e.party?.gstin || '—',
    amount: e.amount || 0,
    expected: expectedOf([e]),
    dueDate: e.dueDate ?? null,
    agreedDueDate: e.agreedDueDate ?? null,
    overdue: isOverdue(e, startOfToday),
    fullySettled: e.status === 'settled',
    hasCommitted: e.status === 'committed',
    grnCredit: e.source?.kind === 'grn_credit',
    creditNote: e.source?.kind === 'credit_note',
    children: [e],
  }
}

// Plant-manager cash-flow view: weekly money-in/out timeline with a projected running balance, plus
// filterable receivables/payables (by due window + party) with mark-paid. Pure ₹ — API 403s otherwise.
export default function CashFlowPage() {
  const ro = useReadOnly()
  const [cf, setCf] = useState<Cashflow | null>(null)
  const [receivables, setReceivables] = useState<AccountEntryRow[]>([])
  const [payables, setPayables] = useState<AccountEntryRow[]>([])
  const [tab, setTab] = useState<'receivable' | 'payable'>('receivable')
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [balInput, setBalInput] = useState('')
  const [savingBal, setSavingBal] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  // Filters
  const [dateFilter, setDateFilter] = useState<DateFilter>('all')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [party, setParty] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const load = useCallback(async () => {
    setErr(null)
    try {
      const [c, r, p] = await Promise.all([fetchCashflow(8), fetchReceivables(), fetchPayables()])
      setCf(c); setReceivables(r.entries); setPayables(p.entries); setBalInput(String(c.openingBalance ?? 0))
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message) ? "Ledger is visible to the plant manager only." : 'Failed to load.')
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const saveBalance = async () => {
    setSavingBal(true)
    try { await setOpeningBalance(Number(balInput) || 0); await load() } catch { /* keep */ } finally { setSavingBal(false) }
  }

  const switchTab = (t: 'receivable' | 'payable') => { setTab(t); setParty('') }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>
  if (err) return <div className="min-h-screen bg-surface-alt p-4 max-w-3xl mx-auto"><h1 className="font-semibold text-ink">Ledger</h1><p className="mt-3 text-sm text-bad">{err}</p></div>

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-3xl mx-auto space-y-4">
      <h1 className="font-semibold text-ink">Ledger</h1>

      {/* Snapshot */}
      {cf && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Stat label="Owed to us (AR)" value={rupees(cf.totals.arOutstanding)} tone="green" />
          <Stat label="We owe (AP due)" value={rupees(cf.totals.apDue)} tone="red" />
          <Stat label="Committed (awaiting receipt)" value={rupees(cf.committed)} tone="gray" />
          <Stat label="Overdue in / out" value={`${rupees(cf.overdue.in)} / ${rupees(cf.overdue.out)}`} tone="amber" />
        </div>
      )}

      {/* Current cash anchor */}
      <div className="bg-surface rounded-lg p-4 shadow-sm">
        <p className="text-sm font-medium text-ink-soft">Current cash on hand</p>
        <p className="text-xs text-ink-faint mb-2">As of {cf ? fmtDate(cf.asOf) : '—'} — resets to today each time you save. Enter your actual bank + cash total now; expenses logged afterward are subtracted below automatically, so don't deduct them yourself.</p>
        <div className="flex gap-2 items-center">
          <span className="text-ink-soft">₹</span>
          <input type="number" value={balInput} onChange={e => setBalInput(e.target.value)} disabled={ro}
            className="w-40 border border-line rounded-lg px-3 py-2 text-sm text-right tabular-nums" />
          {!ro && <button onClick={saveBalance} disabled={savingBal}
            className="bg-ink text-canvas rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40">
            {savingBal ? 'Saving…' : 'Save'}</button>}
        </div>
        {cf && cf.expenseSpentSinceAnchor > 0 && (
          <div className="mt-3 pt-3 border-t border-line-soft text-sm space-y-0.5">
            <div className="flex justify-between text-ink-soft">
              <span>Less business-account expenses since {fmtDate(cf.asOf)}</span>
              <span className="tabular-nums text-bad">− {rupees(cf.expenseSpentSinceAnchor)}</span>
            </div>
            <div className="flex justify-between font-semibold text-ink">
              <span>Current cash</span>
              <span className="tabular-nums">{rupees(cf.currentBalance)}</span>
            </div>
          </div>
        )}
      </div>

      {/* Weekly timeline */}
      {cf && (
        <div className="bg-surface rounded-lg shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-line-soft"><p className="text-sm font-medium text-ink-soft">Next 8 weeks · money in vs out</p><p className="text-xs text-ink-faint">Money in is dated by how long each client usually takes to pay (Client Setup). Amounts are what should still come in: GRN value less TDS, credit notes and payments received.</p></div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="bg-surface-alt text-xs text-ink-soft">
                <th className="text-left px-4 py-2 font-medium">Week</th>
                <th className="text-right px-3 py-2 font-medium">In</th>
                <th className="text-right px-3 py-2 font-medium">Out</th>
                <th className="text-right px-3 py-2 font-medium">Net</th>
                <th className="text-right px-4 py-2 font-medium">Running</th>
              </tr></thead>
              <tbody>
                <tr className="border-t border-line-soft text-ink-soft">
                  <td className="px-4 py-2 font-medium text-warn">Overdue</td>
                  <td className="px-3 py-2 text-right tabular-nums text-good">{rupees(cf.overdue.in)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-bad">{rupees(cf.overdue.out)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">—</td>
                  <td className="px-4 py-2 text-right tabular-nums">—</td>
                </tr>
                {cf.weeks.map((w) => (
                  <tr key={w.weekStart} className="border-t border-line-soft">
                    <td className="px-4 py-2 text-ink-soft">{weekLabel(w.weekStart)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-good">{w.in ? rupees(w.in) : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-bad">{w.out ? rupees(w.out) : '—'}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${w.net < 0 ? 'text-bad' : 'text-ink-soft'}`}>{w.net ? rupees(w.net) : '—'}</td>
                    <td className={`px-4 py-2 text-right tabular-nums font-medium ${w.running < 0 ? 'text-bad bg-bad-soft' : 'text-ink'}`}>{rupees(w.running)}{w.running < 0 ? ' ⚠️' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Lists
        tab={tab} switchTab={switchTab}
        receivables={receivables} payables={payables} weeks={cf?.weeks ?? []}
        dateFilter={dateFilter} setDateFilter={setDateFilter}
        customFrom={customFrom} setCustomFrom={setCustomFrom}
        customTo={customTo} setCustomTo={setCustomTo}
        party={party} setParty={setParty}
        expanded={expanded} setExpanded={setExpanded}
        busy={busy} setBusy={setBusy} reload={load}
      />
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone: 'green' | 'red' | 'amber' | 'gray' }) {
  const c = tone === 'green' ? 'text-good' : tone === 'red' ? 'text-bad' : tone === 'amber' ? 'text-warn' : 'text-ink-soft'
  return (
    <div className="bg-surface rounded-lg p-3 shadow-sm">
      <p className="text-[11px] text-ink-faint leading-tight">{label}</p>
      <p className={`text-base font-semibold tabular-nums ${c}`}>{value}</p>
    </div>
  )
}

// ── Filterable receivables/payables lists ─────────────────────────────────────────────────────────
interface ListsProps {
  tab: 'receivable' | 'payable'; switchTab: (t: 'receivable' | 'payable') => void
  receivables: AccountEntryRow[]; payables: AccountEntryRow[]; weeks: CashflowWeek[]
  dateFilter: DateFilter; setDateFilter: (d: DateFilter) => void
  customFrom: string; setCustomFrom: (s: string) => void
  customTo: string; setCustomTo: (s: string) => void
  party: string; setParty: (s: string) => void
  expanded: Set<string>; setExpanded: (s: Set<string>) => void
  busy: string | null; setBusy: (s: string | null) => void
  reload: () => Promise<void>
}

function Lists(p: ListsProps) {
  const { tab, receivables, payables, weeks, dateFilter, party } = p
  const startOfToday = startOfTodayLocal()
  // Week options mirror the summary timeline row-for-row (weekLabel gives 'This week' / 'Week of …').
  const weekOptions = weeks.map(w => ({ value: w.weekStart, label: weekLabel(w.weekStart) }))

  const allRows = useMemo(
    () => buildRows(tab === 'receivable' ? receivables : payables, tab, startOfToday),
    [tab, receivables, payables, startOfToday],
  )

  // Party options come from the full (unfiltered) row set so every client/vendor stays selectable.
  const parties = useMemo(
    () => [...new Set(allRows.map(r => r.party).filter(x => x && x !== '—'))].sort((a, b) => a.localeCompare(b)),
    [allRows],
  )

  const inDateWindow = (r: DisplayRow): boolean => {
    if (dateFilter === 'all') return true
    if (dateFilter === 'overdue') return r.overdue
    if (dateFilter === 'custom') {
      if (!r.dueDate) return false
      const t = new Date(r.dueDate).getTime()
      const from = p.customFrom ? new Date(p.customFrom + 'T00:00:00').getTime() : -Infinity
      const to = p.customTo ? new Date(p.customTo + 'T23:59:59').getTime() : Infinity
      return t >= from && t <= to
    }
    // A specific week bucket: dateFilter is that week's start ISO. Already-overdue rows belong to the
    // Overdue option only (keeps 'This week' = upcoming-this-week, disjoint from Overdue).
    if (!r.dueDate || r.overdue) return false
    const t = new Date(r.dueDate).getTime()
    const ws = new Date(dateFilter).getTime()
    return t >= ws && t < ws + WEEK_MS
  }

  const rows = useMemo(() => {
    return allRows
      .filter(r => (party ? r.party === party : true))
      .filter(inDateWindow)
      .sort((a, b) => {
        if (a.fullySettled !== b.fullySettled) return a.fullySettled ? 1 : -1
        // Outstanding: soonest due first. Settled: most recent first (the server sends only the last 90 days).
        if (a.fullySettled) {
          const ad = a.dueDate ? new Date(a.dueDate).getTime() : -Infinity
          const bd = b.dueDate ? new Date(b.dueDate).getTime() : -Infinity
          return ad === bd ? 0 : bd > ad ? 1 : -1
        }
        const ad = a.dueDate ? new Date(a.dueDate).getTime() : Infinity
        const bd = b.dueDate ? new Date(b.dueDate).getTime() : Infinity
        return ad === bd ? 0 : ad - bd
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRows, party, dateFilter, p.customFrom, p.customTo])

  const toggleExpand = (key: string) => {
    const next = new Set(p.expanded)
    next.has(key) ? next.delete(key) : next.add(key)
    p.setExpanded(next)
  }

  // Settle/unsettle a row: for an invoice group this settles (or undoes) every underlying dispatch entry.
  const toggleRow = async (r: DisplayRow) => {
    p.setBusy(r.key)
    try {
      if (r.fullySettled) {
        for (const e of r.children) if (e.status === 'settled') await unsettleEntry(e._id)
      } else {
        for (const e of r.children) if (e.status === 'open') await settleEntry(e._id)
      }
      await p.reload()
    } catch { /* keep */ } finally { p.setBusy(null) }
  }

  const filtersActive = dateFilter !== 'all' || !!party
  const partyLabel = tab === 'receivable' ? 'client' : 'vendor'

  return (
    <div className="bg-surface rounded-lg shadow-sm overflow-hidden">
      <div className="flex border-b border-line-soft">
        {(['receivable', 'payable'] as const).map(t => (
          <button key={t} onClick={() => p.switchTab(t)}
            className={`flex-1 px-4 py-2.5 text-sm font-medium ${tab === t ? 'text-ink border-b-2 border-ink' : 'text-ink-faint'}`}>
            {t === 'receivable' ? 'Receivables (money in)' : 'Payables (money out)'}</button>
        ))}
      </div>

      {/* Filters */}
      <div className="px-4 py-3 border-b border-line-soft space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <select value={dateFilter} onChange={e => p.setDateFilter(e.target.value)}
            className="border border-line rounded-lg px-2 py-1 text-xs text-ink-soft">
            <option value="all">All dates</option>
            <option value="overdue">Overdue</option>
            {weekOptions.map(w => <option key={w.value} value={w.value}>{w.label}</option>)}
            <option value="custom">Custom range…</option>
          </select>
          <select value={party} onChange={e => p.setParty(e.target.value)}
            className="border border-line rounded-lg px-2 py-1 text-xs text-ink-soft max-w-[50%]">
            <option value="">All {partyLabel}s</option>
            {parties.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </div>
        {dateFilter === 'custom' && (
          <div className="flex items-center gap-1.5 text-xs text-ink-soft">
            <input type="date" value={p.customFrom} onChange={e => p.setCustomFrom(e.target.value)}
              className="border border-line rounded-lg px-2 py-1 text-xs" />
            <span>to</span>
            <input type="date" value={p.customTo} onChange={e => p.setCustomTo(e.target.value)}
              className="border border-line rounded-lg px-2 py-1 text-xs" />
          </div>
        )}
      </div>

      <div className="divide-y divide-line">
        {rows.length === 0 && (
          <p className="px-4 py-6 text-sm text-ink-faint text-center">
            {filtersActive ? `No ${tab}s match these filters.` : 'Nothing here yet.'}</p>
        )}
        {rows.map(r => (
          <Row key={r.key} r={r} tab={tab} busy={p.busy}
            expanded={p.expanded.has(r.key)} onExpand={() => toggleExpand(r.key)} onToggle={() => toggleRow(r)} />
        ))}
      </div>
    </div>
  )
}

function Row({ r, tab, busy, expanded, onExpand, onToggle }: {
  r: DisplayRow; tab: 'receivable' | 'payable'; busy: string | null
  expanded: boolean; onExpand: () => void; onToggle: () => void
}) {
  const ro = useReadOnly()
  const amountText = r.fullySettled || r.expected == null || Math.abs(r.expected - r.amount) < 1 ? rupees(r.amount)
    : r.grnCredit || r.creditNote ? `${rupees(r.amount)} (already taken off its invoice)`
    : r.expected === 0 ? `nothing more expected (invoice ${rupees(r.amount)})`
    : `${rupees(r.expected)} (invoice ${rupees(r.amount)})`
  const dueText = !r.fullySettled && r.expected === 0 ? '' : r.hasCommitted ? 'committed (awaiting receipt)'
    : r.dueDate ? (r.agreedDueDate && !r.fullySettled ? `expected ${fmtDate(r.dueDate)} (terms: ${fmtDate(r.agreedDueDate)})` : `due ${fmtDate(r.dueDate)}`) : ''
  const settleLabel = r.fullySettled ? 'Undo'
    : r.grnCredit || r.creditNote ? 'Mark applied'
    : tab === 'receivable' ? 'Mark received' : 'Mark paid'

  return (
    <div className="px-4 py-2.5">
      <div className="flex items-center gap-3">
        {r.isGroup ? (
          <button onClick={onExpand} className="shrink-0 w-4 text-ink-faint text-xs" aria-label="Toggle dispatches">
            {expanded ? '▾' : '▸'}</button>
        ) : <span className="shrink-0 w-4" />}
        <div className="flex-1 min-w-0">
          <p className={`text-sm truncate ${r.overdue ? 'text-bad font-semibold' : 'text-ink'}`}>
            {r.party}
            {r.grnCredit && <span className="ml-1.5 text-[10px] font-medium text-warn bg-warn-soft border border-warn rounded px-1 py-0.5">GRN credit</span>}
            {r.creditNote && <span className="ml-1.5 text-[10px] font-medium text-warn bg-warn-soft border border-warn rounded px-1 py-0.5">Credit note{r.children[0]?.appliesTo?.invoiceNo ? ` · against ${r.children[0].appliesTo.invoiceNo}` : ''}</span>}
            {r.overdue && <span className="ml-1.5 text-[10px] font-semibold text-bad bg-bad-soft border border-bad rounded px-1 py-0.5">{r.agreedDueDate && new Date(r.agreedDueDate) >= startOfTodayLocal() ? 'LATE' : 'OVERDUE'}</span>}
          </p>
          <p className="text-[11px] text-ink-faint">
            {r.isGroup ? `Invoice ${r.invoiceNo} · ${r.children.length} dispatches`
              : r.invoiceNo ? `Invoice ${r.invoiceNo} · ${entryRef(r.children[0])}`
              : entryRef(r.children[0])}
            {' · '}{amountText}
            {dueText && <span className={r.overdue ? 'text-bad font-medium' : ''}> · {dueText}</span>}
            {r.fullySettled ? ' · settled' : ''}
          </p>
        </div>
        {!ro && !r.hasCommitted && (
          <button onClick={onToggle} disabled={busy === r.key}
            className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${r.fullySettled ? 'border border-line text-ink-soft' : 'bg-good text-white'}`}>
            {busy === r.key ? '…' : settleLabel}</button>
        )}
      </div>

      {r.isGroup && expanded && (
        <div className="mt-2 ml-7 space-y-1 border-l border-line-soft pl-3">
          {r.children.map(c => (
            <div key={c._id} className="flex justify-between text-[11px] text-ink-soft">
              <span className="truncate pr-2">{dispatchRef(c)}</span>
              <span className="tabular-nums shrink-0">
                {rupees(c.amount)}{c.status === 'settled' ? ' · settled' : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
