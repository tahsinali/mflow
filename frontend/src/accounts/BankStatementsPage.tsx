import { Fragment, useCallback, useEffect, useState } from 'react'
import { apiGetBlob, apiErrorMessage } from '../api/client'
import { useAuth, useReadOnly } from '../auth/AuthContext'
import { uploadBankStatementFile } from '../photos/uploadPhoto'
import {
  resolveStatement, commitStatement, fetchMonthAggregate, fetchStatement, retagStatement, updateBalances, fetchCategories, fetchBankAccounts, runHandshake, exportUrl,
  type ResolveResult, type ResolvedLine, type MonthAggregate, type MonthCoverage,
} from './bankStatementApi'

// Monthly bank statement → upload/parse → tag each line against the org's income/expense category
// chart → commit → month view with the MFlow-vs-bank sanity check → optional cash-on-hand handshake
// + CSV/PDF exports. Money-gated like the rest of accounts/* (plant_manager + accountant only) — the
// backend enforces this via hasMoneyAccess on every /bank-statements route; this page mirrors that
// client-side so the wrong role sees a plain message instead of a flash of 403s.

const MONEY_ROLES = ['plant_manager', 'accountant']
const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
// Bank-line dates are stored as the bank's own (IST) wall-clock digits labelled UTC — the server
// runs in UTC and the parser emits zone-less times. Format in UTC so the screen shows the bank's
// date, matching month filing + exports. Converting to Asia/Kolkata pushed rows after 18:30 a day on.
const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short', year: '2-digit' }) : '—'
const currentMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)

// Parse an amount filter box into rupees. Accepts plain numbers ("100000") and Indian shorthand
// ("50k", "1L"/"1lakh", "2cr"/"2crore") so "show me all items > 1L" is one keystroke. Returns null
// for empty/unparseable input (→ that bound is simply not applied).
const parseAmt = (s: string): number | null => {
  const t = s.trim().toLowerCase().replace(/[₹,\s]/g, '')
  const m = t.match(/^(\d*\.?\d+)(k|l|lac|lakh|cr|crore)?$/)
  if (!m) return null
  const n = parseFloat(m[1])
  const unit = m[2]
  if (unit === 'k') return n * 1_000
  if (unit === 'l' || unit === 'lac' || unit === 'lakh') return n * 100_000
  if (unit === 'cr' || unit === 'crore') return n * 10_000_000
  return n
}

interface Category { key: string; label: string; active?: boolean; isTransfer?: boolean }

async function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}

export default function BankStatementsPage() {
  const { user } = useAuth()
  const ro = useReadOnly()
  const orgId = user?.orgId ?? ''
  const isMoney = (user?.roles ?? []).some(r => MONEY_ROLES.includes(r))

  const [expenseCats, setExpenseCats] = useState<Category[]>([])
  const [incomeCats, setIncomeCats] = useState<Category[]>([])
  const [catsErr, setCatsErr] = useState(false)
  // Declared bank accounts (from System Admin) — the authoritative dropdown for the upload form.
  const [declaredAccounts, setDeclaredAccounts] = useState<string[]>([])
  const [viewMonth, setViewMonth] = useState(currentMonth())
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    if (!isMoney) return
    fetchCategories()
      .then(r => {
        setIncomeCats(r.income ?? [])
        setExpenseCats(r.expense ?? [])
      })
      .catch(() => setCatsErr(true))
    fetchBankAccounts()
      .then(r => setDeclaredAccounts((r.accounts ?? []).map(a => a.label)))
      .catch(() => setDeclaredAccounts([]))
  }, [isMoney])

  if (!isMoney) {
    return (
      <div className="min-h-screen bg-surface-alt p-4 max-w-3xl mx-auto">
        <h1 className="font-semibold text-ink">Bank Statements</h1>
        <p className="mt-3 text-sm text-bad">Bank Statements are visible to the plant manager and accountant only.</p>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-4xl mx-auto space-y-4">
      <div>
        <h1 className="font-semibold text-ink text-xl">Bank Statements</h1>
        <p className="text-sm text-ink-soft mt-0.5">
          Upload a monthly statement, tag each line against the category chart, then reconcile against MFlow's own books.
        </p>
      </div>
      {catsErr && (
        <p className="text-xs text-warn">
          Could not load the category list — lines can still be committed untagged and tagged later.
        </p>
      )}

      {!ro && <UploadReview
        orgId={orgId}
        declaredAccounts={declaredAccounts}
        onCommitted={(months) => {
          if (months.length) setViewMonth(months[months.length - 1])
          setRefreshKey(k => k + 1)
        }}
      />}

      <MonthView
        month={viewMonth}
        onMonthChange={setViewMonth}
        refreshKey={refreshKey}
        declaredAccounts={declaredAccounts}
        incomeCats={incomeCats}
        expenseCats={expenseCats}
      />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Region 1 + 2: upload → resolve/parse → review + tag → commit
// ─────────────────────────────────────────────────────────────────────────────
// A line the review grid can show + tag. Both a fresh upload (ResolvedLine) and a committed
// statement (built from CommittedLine) satisfy this shape; `index` is the stable key used for
// selection and for the retag/commit payloads.
interface GridLine {
  index: number; date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number; categoryKey: string | null
}

// The interactive review grid — filters (untagged-only, counterparty/category search, amount range,
// date range, amount sort), a running total for the current view, multi-select + bulk tagging,
// per-row category edit + "tag all this counterparty", and pagination. Extracted so the SAME grid
// drives both a fresh upload AND an already-committed statement (edit-after-the-fact). It owns only
// view state (filters/selection/page); the line data + tag changes live in the parent via onTag.
const GRID_PAGE_SIZE = 50
// Tag dropdowns list categories A–Z (Tahsin 2026-11-03); the reports keep the chart's own order.
const byLabel = (cats: Category[]) => [...cats].sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))

// Drag-resizable grid columns (Tahsin 2026-11-03). Widths are a per-viewer convenience kept in
// localStorage; drag a header's right edge, double-click it to reset that column.
const GRID_COLS = ['date', 'description', 'counterparty', 'amount', 'category', 'actions'] as const
type GridCol = typeof GRID_COLS[number]
const GRID_COL_DEFAULTS: Record<GridCol, number> = { date: 96, description: 240, counterparty: 160, amount: 112, category: 190, actions: 210 }
const GRID_COL_MIN = 56
const GRID_COL_KEY = 'bankGridColWidths'
function useColumnWidths() {
  const [widths, setWidths] = useState<Record<GridCol, number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(GRID_COL_KEY) ?? '{}')
      const w = { ...GRID_COL_DEFAULTS }
      for (const c of GRID_COLS) if (Number.isFinite(saved?.[c]) && saved[c] >= GRID_COL_MIN) w[c] = saved[c]
      return w
    } catch { return { ...GRID_COL_DEFAULTS } }
  })
  useEffect(() => { try { localStorage.setItem(GRID_COL_KEY, JSON.stringify(widths)) } catch { /* non-fatal */ } }, [widths])
  const startResize = (col: GridCol) => (e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation()
    const startX = e.clientX, startW = widths[col]
    const move = (ev: PointerEvent) => setWidths(w => ({ ...w, [col]: Math.max(GRID_COL_MIN, Math.round(startW + ev.clientX - startX)) }))
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.body.style.cursor = '' }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
    document.body.style.cursor = 'col-resize'
  }
  const resetCol = (col: GridCol) => setWidths(w => ({ ...w, [col]: GRID_COL_DEFAULTS[col] }))
  return { widths, startResize, resetCol }
}
function ResizeHandle({ onPointerDown, onReset }: { onPointerDown: (e: React.PointerEvent) => void; onReset: () => void }) {
  return (
    <span role="separator" aria-orientation="vertical" title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown} onDoubleClick={onReset} onClick={e => e.stopPropagation()}
      className="absolute right-0 top-0 h-full w-2 cursor-col-resize select-none touch-none border-r-2 border-transparent hover:border-accent" />
  )
}

function LineGridEditor({ lines, onTag, incomeCats, expenseCats }: {
  lines: GridLine[]
  onTag: (indices: number[], categoryKey: string | null) => void
  incomeCats: Category[]; expenseCats: Category[]
}) {
  const ro = useReadOnly()
  const { widths, startResize, resetCol } = useColumnWidths()
  const th = 'relative text-xs font-medium text-ink-soft px-2 py-2'
  const handle = (c: GridCol) => <ResizeHandle onPointerDown={startResize(c)} onReset={() => resetCol(c)} />
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [lastClicked, setLastClicked] = useState<number | null>(null)
  const [bulkMsg, setBulkMsg] = useState('')
  const [untaggedOnly, setUntaggedOnly] = useState(false)
  const [cpSearch, setCpSearch] = useState('')
  const [catSearch, setCatSearch] = useState('')
  const [minAmt, setMinAmt] = useState('')
  const [maxAmt, setMaxAmt] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  // One sort at a time — by amount or by date. Clicking a header cycles ▼ (high/newest first) →
  // ▲ → off; clicking the other header switches to it.
  const [sort, setSort] = useState<{ by: 'amount' | 'date'; dir: 'asc' | 'desc' } | null>(null)

  const catsFor = (dir: 'in' | 'out') => (dir === 'in' ? incomeCats : expenseCats)
  const catLabelOf = (l: GridLine) => l.categoryKey ? (catsFor(l.direction).find(c => c.key === l.categoryKey)?.label ?? '') : ''
  const dateOf = (l: GridLine) => (l.date ? new Date(l.date).toISOString().slice(0, 10) : '')
  // "Untagged" = has no category label in the CURRENT chart — so a blank tag AND an orphan key (one
  // whose category was removed from the chart, e.g. an old "Client receipts") both count. Those
  // orphan rows show blank in the dropdown, so they must be filterable as untagged / needs-tagging.
  const isUntagged = (l: GridLine) => !catLabelOf(l)
  // Category-search text: the real label, or "untagged" for rows with none — so typing "untagged"
  // finds exactly the rows that need a category (matching what the checkbox surfaces).
  const catSearchText = (l: GridLine) => catLabelOf(l) || 'untagged'
  const untaggedCount = lines.filter(isUntagged).length

  const cpq = cpSearch.trim().toLowerCase()
  const catq = catSearch.trim().toLowerCase()
  const minV = parseAmt(minAmt)
  const maxV = parseAmt(maxAmt)
  let displayLines = lines
  if (untaggedOnly) displayLines = displayLines.filter(isUntagged)
  if (cpq) displayLines = displayLines.filter(l => (l.counterparty ?? '').toLowerCase().includes(cpq) || l.description.toLowerCase().includes(cpq))
  if (catq) displayLines = displayLines.filter(l => catSearchText(l).toLowerCase().includes(catq))
  if (minV !== null) displayLines = displayLines.filter(l => l.amount >= minV)
  if (maxV !== null) displayLines = displayLines.filter(l => l.amount <= maxV)
  if (fromDate) displayLines = displayLines.filter(l => dateOf(l) !== '' && dateOf(l) >= fromDate)
  if (toDate) displayLines = displayLines.filter(l => dateOf(l) !== '' && dateOf(l) <= toDate)
  if (sort) {
    const sign = sort.dir === 'asc' ? 1 : -1
    // Date sort uses the full timestamp (same-day rows order by time); undated rows always go last.
    const t = (l: GridLine) => (l.date ? new Date(l.date).getTime() : null)
    displayLines = [...displayLines].sort((a, b) => {
      if (sort.by === 'amount') return sign * (a.amount - b.amount)
      const ta = t(a), tb = t(b)
      if (ta === null || tb === null) return ta === null ? (tb === null ? 0 : 1) : -1
      return sign * (ta - tb)
    })
  }
  const filtersActive = untaggedOnly || !!cpq || !!catq || minAmt.trim() !== '' || maxAmt.trim() !== '' || !!fromDate || !!toDate || !!sort
  const clearFilters = () => { setUntaggedOnly(false); setCpSearch(''); setCatSearch(''); setMinAmt(''); setMaxAmt(''); setFromDate(''); setToDate(''); setSort(null); setPage(0) }
  const cycleSort = (by: 'amount' | 'date') => {
    setSort(s => (s?.by !== by ? { by, dir: 'desc' } : s.dir === 'desc' ? { by, dir: 'asc' } : null)); setPage(0)
  }
  const sortMark = (by: 'amount' | 'date') => (sort?.by === by ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : '')
  const shownIn = displayLines.reduce((s, l) => s + (l.direction === 'in' ? l.amount : 0), 0)
  const shownOut = displayLines.reduce((s, l) => s + (l.direction === 'out' ? l.amount : 0), 0)

  const pageCount = Math.max(1, Math.ceil(displayLines.length / GRID_PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const visibleLines = displayLines.slice(safePage * GRID_PAGE_SIZE, safePage * GRID_PAGE_SIZE + GRID_PAGE_SIZE)

  // Shift-click a row's checkbox to select (or clear) every row between it and the last one clicked.
  const toggleRow = (index: number, shift: boolean) => {
    const pos = visibleLines.findIndex(l => l.index === index)
    const anchor = lastClicked !== null ? visibleLines.findIndex(l => l.index === lastClicked) : -1
    setSelected(s => {
      const n = new Set(s)
      const on = !n.has(index)
      if (shift && anchor >= 0 && pos >= 0) {
        const [a, b] = anchor < pos ? [anchor, pos] : [pos, anchor]
        for (const l of visibleLines.slice(a, b + 1)) on ? n.add(l.index) : n.delete(l.index)
      } else on ? n.add(index) : n.delete(index)
      return n
    })
    setLastClicked(index); setBulkMsg('')
  }
  const pageAllSelected = visibleLines.length > 0 && visibleLines.every(l => selected.has(l.index))
  const togglePage = () => { setBulkMsg(''); setSelected(s => { const n = new Set(s); if (pageAllSelected) visibleLines.forEach(l => n.delete(l.index)); else visibleLines.forEach(l => n.add(l.index)); return n }) }
  const allMatchingSelected = displayLines.length > 0 && displayLines.every(l => selected.has(l.index))
  const selectAllMatching = () => { setBulkMsg(''); setSelected(new Set(displayLines.map(l => l.index))) }
  const selIn = lines.filter(l => selected.has(l.index) && l.direction === 'in').length
  const selOut = selected.size - selIn
  // A category is either Money in or Money out, so it can only go on rows of that direction. Tag
  // those, and leave the other-direction rows ticked so they can be given a category of their own.
  const applyToSelected = (categoryKey: string) => {
    if (!categoryKey) return
    const dir: 'in' | 'out' = incomeCats.some(c => c.key === categoryKey) ? 'in' : 'out'
    const label = catsFor(dir).find(c => c.key === categoryKey)?.label ?? categoryKey
    const hit = lines.filter(l => selected.has(l.index) && l.direction === dir).map(l => l.index)
    const left = selected.size - hit.length
    onTag(hit, categoryKey)
    setSelected(s => { const n = new Set(s); hit.forEach(i => n.delete(i)); return n })
    setBulkMsg(`Tagged ${hit.length} row${hit.length === 1 ? '' : 's'} as ${label}.` + (left
      ? ` ${left} money-${dir === 'in' ? 'out' : 'in'} row${left === 1 ? ' is' : 's are'} still ticked — ${label} only applies to money ${dir}.`
      : ' Press Save changes to keep it.'))
  }
  // Group by counterparty when there is one; many rows (generic bank charges, fees) have a blank
  // counterparty but a distinctive, repeated description — fall back to that instead of losing the
  // bulk-tag opportunity entirely (mirrors the backend's own transactionKey() fallback).
  const groupKeyOf = (l: GridLine) => (l.counterparty || l.description || '').toLowerCase().trim()
  const groupLabelOf = (l: GridLine) => l.counterparty || l.description
  const tagAllFromCounterparty = (line: GridLine) => {
    const key = groupKeyOf(line)
    if (!key || !line.categoryKey) return
    onTag(lines.filter(l => groupKeyOf(l) === key && l.direction === line.direction).map(l => l.index), line.categoryKey)
  }
  // For a still-untagged row, look across ALL lines (not just the filtered/visible ones) for a sibling
  // with the same group key + direction that's already tagged — so the bulk-tag opportunity survives
  // the "Show untagged only" filter instead of depending on a row that vanishes the moment it's tagged.
  const suggestedTagFor = (line: GridLine): { key: string; label: string } | null => {
    const key = groupKeyOf(line)
    if (!key || line.categoryKey) return null
    const sibling = lines.find(l => groupKeyOf(l) === key && l.direction === line.direction && l.categoryKey)
    if (!sibling?.categoryKey) return null
    return { key: sibling.categoryKey, label: catsFor(line.direction).find(c => c.key === sibling.categoryKey)?.label ?? sibling.categoryKey }
  }
  const tagAllAsSuggested = (line: GridLine, categoryKey: string) => {
    const key = groupKeyOf(line)
    onTag(lines.filter(l => groupKeyOf(l) === key && l.direction === line.direction && !l.categoryKey).map(l => l.index), categoryKey)
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <label className="inline-flex items-center gap-1.5 text-ink-soft">
          <input type="checkbox" checked={untaggedOnly} onChange={e => { setUntaggedOnly(e.target.checked); setPage(0); setSelected(new Set()) }} />
          Show untagged only{untaggedCount > 0 ? ` (${untaggedCount})` : ''}
        </label>
        {!ro && selected.size === 0 && (
          <span className="text-xs text-ink-faint">Tick rows to tag several at once (shift-click ticks a range).</span>
        )}
        {!ro && selected.size > 0 && (
          <div className="inline-flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft px-2 py-1">
            <span className="text-ink-soft">{selected.size} selected{selIn && selOut ? ` (${selIn} in, ${selOut} out)` : ''} — tag as</span>
            <select value="" onChange={e => applyToSelected(e.target.value)} className="border border-line rounded-lg px-2 py-1 text-xs bg-surface">
              <option value="">choose…</option>
              <optgroup label="Money in">{byLabel(incomeCats).map(c => <option key={c.key} value={c.key}>{c.label}{c.isTransfer ? ' (transfer)' : ''}</option>)}</optgroup>
              <optgroup label="Money out">{byLabel(expenseCats).map(c => <option key={c.key} value={c.key}>{c.label}{c.isTransfer ? ' (transfer)' : ''}</option>)}</optgroup>
            </select>
            <button type="button" onClick={() => { setSelected(new Set()); setBulkMsg('') }} className="text-xs text-ink-faint hover:text-ink-soft">clear</button>
            {pageAllSelected && !allMatchingSelected && (
              <button type="button" onClick={selectAllMatching} className="text-xs text-accent underline">Select all {displayLines.length} matching rows</button>
            )}
          </div>
        )}
        {bulkMsg && <span className="basis-full text-xs text-good">{bulkMsg}</span>}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col text-xs text-ink-soft">Search counterparty
          <input value={cpSearch} onChange={e => { setCpSearch(e.target.value); setPage(0) }} placeholder="name or description" className="mt-0.5 border border-line rounded-lg px-2 py-1 text-sm w-44" /></label>
        <label className="flex flex-col text-xs text-ink-soft">Search category
          <input value={catSearch} onChange={e => { setCatSearch(e.target.value); setPage(0) }} placeholder="e.g. Delivery or untagged" className="mt-0.5 border border-line rounded-lg px-2 py-1 text-sm w-40" /></label>
        <label className="flex flex-col text-xs text-ink-soft">Min amount
          <input value={minAmt} onChange={e => { setMinAmt(e.target.value); setPage(0) }} placeholder="e.g. 1L" className="mt-0.5 border border-line rounded-lg px-2 py-1 text-sm w-24 tabular-nums" /></label>
        <label className="flex flex-col text-xs text-ink-soft">Max amount
          <input value={maxAmt} onChange={e => { setMaxAmt(e.target.value); setPage(0) }} placeholder="e.g. 5L" className="mt-0.5 border border-line rounded-lg px-2 py-1 text-sm w-24 tabular-nums" /></label>
        <label className="flex flex-col text-xs text-ink-soft">From date
          <input type="date" value={fromDate} onChange={e => { setFromDate(e.target.value); setPage(0) }} className="mt-0.5 border border-line rounded-lg px-2 py-1 text-sm" /></label>
        <label className="flex flex-col text-xs text-ink-soft">To date
          <input type="date" value={toDate} onChange={e => { setToDate(e.target.value); setPage(0) }} className="mt-0.5 border border-line rounded-lg px-2 py-1 text-sm" /></label>
        {filtersActive && <button type="button" onClick={clearFilters} className="text-xs text-ink-soft hover:text-ink underline pb-1.5">Clear filters</button>}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm bg-surface-alt rounded-lg px-3 py-2">
        <span className="text-ink-soft tabular-nums">{displayLines.length} shown</span>
        {shownIn > 0 && <span className="text-good font-medium tabular-nums">+{rupees(shownIn)} in</span>}
        {shownOut > 0 && <span className="text-bad font-medium tabular-nums">−{rupees(shownOut)} out</span>}
        {shownIn > 0 && shownOut > 0 && <span className="text-ink-soft tabular-nums">net {rupees(shownIn - shownOut)}</span>}
        {displayLines.length === 0 && <span className="text-ink-faint">nothing matches these filters</span>}
      </div>

      <div className="overflow-x-auto border border-line-soft rounded-lg">
        <table className="text-sm table-fixed" style={{ width: 32 + GRID_COLS.reduce((n, c) => n + widths[c], 0) }}>
          <colgroup>
            <col style={{ width: 32 }} />
            {GRID_COLS.map(c => <col key={c} style={{ width: widths[c] }} />)}
          </colgroup>
          <thead className="bg-surface-alt">
            <tr>
              <th className="px-2 py-2"><input type="checkbox" aria-label="Select all on page" checked={pageAllSelected} onChange={togglePage} /></th>
              <th className={`${th} text-left`}>
                <button type="button" onClick={() => cycleSort('date')} className="inline-flex items-center gap-1 hover:text-ink" title="Sort by date">
                  Date{sortMark('date')}</button>{handle('date')}</th>
              <th className={`${th} text-left`}>Description{handle('description')}</th>
              <th className={`${th} text-left`}>Counterparty{handle('counterparty')}</th>
              <th className={`${th} text-right`}>
                <button type="button" onClick={() => cycleSort('amount')} className="inline-flex items-center gap-1 hover:text-ink" title="Sort by amount">
                  Amount{sortMark('amount')}</button>{handle('amount')}</th>
              <th className={`${th} text-left`}>Category{handle('category')}</th>
              <th className={th}>{handle('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {visibleLines.map(l => (
              <tr key={l.index} className={`border-t border-line-soft align-top ${selected.has(l.index) ? 'bg-accent-soft/50' : ''}`}>
                <td className="px-2 py-1.5"><input type="checkbox" aria-label="Select row" checked={selected.has(l.index)} onClick={e => toggleRow(l.index, e.shiftKey)} onChange={() => {}} /></td>
                <td className="px-2 py-1.5 truncate text-ink-soft">{fmtDate(l.date)}</td>
                <td className="px-2 py-1.5 text-ink-soft truncate" title={l.description}>{l.description}</td>
                <td className="px-2 py-1.5 text-ink-soft truncate" title={l.counterparty ?? ''}>{l.counterparty ?? '—'}</td>
                <td className={`px-2 py-1.5 text-right tabular-nums font-medium truncate ${l.direction === 'in' ? 'text-good' : 'text-bad'}`}>
                  {l.direction === 'in' ? '+' : '−'}{rupees(l.amount)}</td>
                <td className="px-2 py-1.5">
                  <select disabled={ro} value={l.categoryKey ?? ''} onChange={e => onTag([l.index], e.target.value || null)} className="w-full border border-line rounded-lg px-2 py-1 text-xs bg-surface">
                    <option value="">— untagged —</option>
                    {byLabel(catsFor(l.direction)).map(c => <option key={c.key} value={c.key}>{c.label}{c.isTransfer ? ' (transfer)' : ''}</option>)}
                  </select></td>
                <td className="px-2 py-1.5 break-words">
                  {!ro && groupKeyOf(l) && l.categoryKey && (
                    <button type="button" onClick={() => tagAllFromCounterparty(l)} className="text-[11px] text-accent hover:text-accent">tag all "{groupLabelOf(l)}"</button>)}
                  {(() => {
                    const s = suggestedTagFor(l)
                    return !ro && s && (
                      <button type="button" onClick={() => tagAllAsSuggested(l, s.key)} className="text-[11px] text-accent hover:text-accent">
                        tag all "{groupLabelOf(l)}" as {s.label}</button>
                    )
                  })()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {pageCount > 1 && (
        <div className="flex items-center justify-center gap-3 text-sm">
          <button type="button" onClick={() => setPage(p => Math.max(0, p - 1))} disabled={safePage === 0} className="border border-line rounded-lg px-3 py-1 disabled:opacity-40">Prev</button>
          <span className="text-ink-soft tabular-nums">Page {safePage + 1} of {pageCount}
            <span className="text-ink-faint"> · rows {safePage * GRID_PAGE_SIZE + 1}–{Math.min(displayLines.length, safePage * GRID_PAGE_SIZE + GRID_PAGE_SIZE)} of {displayLines.length}</span></span>
          <button type="button" onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))} disabled={safePage >= pageCount - 1} className="border border-line rounded-lg px-3 py-1 disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  )
}

function UploadReview({ orgId, declaredAccounts, onCommitted }: {
  orgId: string; declaredAccounts: string[]
  onCommitted: (months: string[], accountLabel: string) => void
}) {
  // Restore an in-progress upload (parsed lines + taggings) after a refresh so the expensive Claude
  // parse never has to re-run and no tokens are spent again. Persisted in localStorage per org,
  // dropped on commit, on Discard, or after 7 days — matching the server parse-cache TTL, past which a restored
  // draft couldn't be committed anyway.
  const draftKey = `bankStmtDraft:${orgId}`
  const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000
  const loadDraft = (): { resolved: ResolveResult; lines: ResolvedLine[]; accountLabel: string; savedAt: number } | null => {
    try {
      const raw = localStorage.getItem(draftKey)
      if (!raw) return null
      const d = JSON.parse(raw)
      if (!d?.resolved || !Array.isArray(d.lines) || typeof d.savedAt !== 'number') return null
      if (Date.now() - d.savedAt > DRAFT_TTL_MS) { localStorage.removeItem(draftKey); return null }
      return d
    } catch { return null }
  }
  const [initialDraft] = useState(loadDraft)

  const [busy, setBusy] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [err, setErr] = useState('')
  const [restored, setRestored] = useState(!!initialDraft)
  const [resolved, setResolved] = useState<ResolveResult | null>(initialDraft?.resolved ?? null)
  // Upload and parse are separate steps: picking a file only stores it (seconds); the slow AI read
  // (~60–120s) runs when the operator presses "Parse and Commit". `pending` is the uploaded,
  // not-yet-parsed file. Not persisted across a refresh (it can be large) — re-uploading is fast.
  const [pending, setPending] = useState<{ name: string; dataBase64: string; mediaType: string; fileUrl: string | null } | null>(null)
  const [uploading, setUploading] = useState(false)

  // The parse is a single ~60–120s request with no incremental signal, so a true progress bar isn't
  // possible — instead tick an elapsed-seconds counter so the operator can see it's working, not stuck.
  useEffect(() => {
    if (!busy) { setElapsed(0); return }
    const started = Date.now()
    const id = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(id)
  }, [busy])
  const [accountLabel, setAccountLabel] = useState(initialDraft?.accountLabel ?? '')
  // The account name the parser read off the statement — shown only as a hint for picking the
  // declared account from the dropdown (it is NOT used as the stored label).
  const [detectedLabel, setDetectedLabel] = useState(initialDraft?.accountLabel ?? '')
  const [lines, setLines] = useState<ResolvedLine[]>(initialDraft?.lines ?? [])
  const [committing, setCommitting] = useState(false)
  const [committed, setCommitted] = useState(false)
  const [commitMsg, setCommitMsg] = useState('')

  // Persist the working draft on every change so a refresh restores it. It lives until it is
  // committed, the user Discards it, or a different file is uploaded. Once committed the rows live
  // on the server (tag them in "View and Tag Records"), so the draft is dropped: keeping it made a
  // refresh restore an already-saved upload as if it were unsaved, with a stray Commit button.
  useEffect(() => {
    try {
      if (resolved && !committed)
        localStorage.setItem(draftKey, JSON.stringify({ resolved, lines, accountLabel, savedAt: Date.now() }))
      else localStorage.removeItem(draftKey)
    } catch { /* storage full/disabled — non-fatal, just loses refresh-safety */ }
  }, [resolved, lines, accountLabel, committed, draftKey])

  const discardDraft = () => {
    if (!confirm('Discard this upload and its tagging? Anything you already committed stays saved — this only clears the in-progress upload.')) return
    setResolved(null); setPending(null); setLines([]); setAccountLabel(''); setDetectedLabel(''); setRestored(false); setCommitMsg(''); setCommitted(false)
    try { localStorage.removeItem(draftKey) } catch { /* noop */ }
  }

  async function onFile(f: File | null) {
    if (!f) return
    setUploading(true); setErr(''); setCommitMsg(''); setResolved(null); setPending(null); setLines([]); setDetectedLabel(''); setRestored(false); setCommitted(false)
    try {
      const [fileUrl, dataBase64] = await Promise.all([
        uploadBankStatementFile(f, orgId),
        toBase64(f),
      ])
      setPending({ name: f.name, dataBase64, mediaType: f.type || 'text/csv', fileUrl })
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally {
      setUploading(false)
    }
  }

  // Rows grouped by the calendar month their OWN date falls in — not a single month the operator
  // picks. Surfaced before commit so a file with stray out-of-period rows (a misfiled statement, a
  // bank export quirk) is visible up front instead of silently landing under the wrong month.
  const monthCounts = (() => {
    const m = new Map<string, number>()
    for (const l of lines) {
      const key = l.date ? l.date.slice(0, 7) : (resolved?.month ?? 'unknown date')
      m.set(key, (m.get(key) ?? 0) + 1)
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  })()

  const canCommit = !!(resolved || pending) && !!accountLabel.trim() && !busy && !committing && !committed

  // "Parse and Commit": parse first if this file hasn't been read yet, then commit. If the parse
  // succeeds but the commit fails, the parse is kept — the retry is a plain Commit, no re-read.
  async function commit() {
    let res = resolved
    let ls = lines
    setErr(''); setCommitMsg('')
    if (!res) {
      if (!pending) return
      setBusy(true)
      try {
        res = await resolveStatement(pending.dataBase64, pending.mediaType, pending.fileUrl)
        ls = res.lines
        setResolved(res); setLines(res.lines)
        // Show the account name read off the statement only as a hint — we deliberately do NOT
        // auto-select it. The operator must pick the declared account by hand so the CSV lands in
        // the right bank account (a wrong auto-match caused same-month double-counting before).
        setDetectedLabel(res.accountLabel ?? '')
        setPending(null)
      } catch (e) {
        setErr(apiErrorMessage(e))
        return
      } finally {
        setBusy(false)
      }
    }
    setCommitting(true)
    try {
      const r = await commitStatement({
        fileHash: res.fileHash,
        accountLabel: accountLabel.trim(),
        lines: ls.map(l => ({ index: l.index, categoryKey: l.categoryKey ?? '' })),
      })
      setRestored(false); setCommitted(true)
      const months = r.statements.map(s => s.month)
      // A file adds to what each month already holds — it replaces only the days it covers.
      const kept = r.statements.reduce((n, s) => n + (s.kept ?? 0), 0)
      const keptNote = kept ? ` Added to ${kept} transaction${kept === 1 ? '' : 's'} already there from earlier uploads.` : ''
      setCommitMsg((months.length > 1
        ? `Saved across ${months.length} months (${months.join(', ')}) — find them in “View and Tag Records” below to tag rows.`
        : 'Saved. Find this statement in “View and Tag Records” below to tag its rows. Upload a new file or Discard to start another.') + keptNote)
      onCommitted(months, accountLabel.trim())
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally {
      setCommitting(false)
    }
  }

  return (
    <div className="bg-surface rounded-lg shadow-sm p-4 space-y-3">
      <p className="text-sm font-medium text-ink-soft">Upload a Bank Statement</p>

      {/* Account is chosen FIRST, above the file picker — the operator picks it deliberately (default
          empty) so each CSV lands in the right bank account. Tagging is not done here: rows commit
          untagged (except what the system has already learned) and are tagged in the "View and Tag
          Records" section below. There's no Month field — each row is filed under its own date. */}
      <label className="block text-sm max-w-sm">
        <span className="text-ink-soft">Bank account</span>
        {declaredAccounts.length === 0 ? (
          <p className="mt-1 text-xs text-warn bg-warn-soft border border-warn rounded-lg px-2 py-2">
            No bank accounts declared yet. Add them under System Admin → Bank accounts, then reload this page.
          </p>
        ) : (
          <>
            <select value={accountLabel} onChange={e => { setAccountLabel(e.target.value); setCommitMsg('') }}
              className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm bg-surface">
              <option value="">Select account…</option>
              {declaredAccounts.map(l => <option key={l} value={l}>{l}</option>)}
            </select>
            {detectedLabel && !accountLabel && (
              <span className="mt-1 block text-xs text-ink-faint">Detected on statement: "{detectedLabel}"</span>
            )}
          </>
        )}
      </label>

      <label className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-ink text-canvas text-sm font-medium ${uploading || busy || committing ? 'opacity-60' : 'cursor-pointer'}`}>
        {uploading ? 'Uploading…' : 'Upload CSV'}
        <input
          type="file" accept=".csv,text/csv" className="hidden" disabled={uploading || busy || committing}
          onChange={e => { const f = e.target.files?.[0] ?? null; e.target.value = ''; onFile(f) }}
        />
      </label>
      {err && <p className="text-sm text-bad">{err}</p>}

      {restored && resolved && (
        <div className="flex items-center justify-between gap-2 text-sm bg-accent-soft border border-accent rounded-lg px-3 py-2">
          <span className="text-accent">Restored your in-progress upload — no re-parse needed. Confirm the account and Commit, or discard to start over.</span>
          <button type="button" onClick={discardDraft} className="text-xs text-accent underline hover:text-accent whitespace-nowrap">Discard</button>
        </div>
      )}

      {(resolved || pending) && (
        <div className="space-y-3 pt-3 border-t border-line-soft">
          {pending && !resolved && (
            <p className="text-sm text-ink-soft">
              Uploaded <span className="font-medium text-ink">{pending.name}</span> — not read yet. Pick the account and press Parse and Commit.
            </p>
          )}
          {resolved?.cached && (
            <p className="text-xs text-ink-soft bg-surface-alt border border-line-soft rounded-lg px-3 py-1.5">
              Recognised this file — reused its saved data, so no AI re-read (and no cost). If it's already committed, Commit again to update it, or just tag it in View and Tag Records below.
            </p>
          )}
          {resolved && <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
            <div>
              <span className="text-ink-soft">Rows parsed</span>
              <div className="mt-1 font-semibold tabular-nums">{lines.length}</div>
            </div>
            <div>
              <span className="text-ink-soft">Opening balance</span>
              <div className="mt-1 font-semibold tabular-nums">{rupees(resolved.openingBalance ?? 0)}</div>
            </div>
            <div>
              <span className="text-ink-soft">Closing balance</span>
              <div className="mt-1 font-semibold tabular-nums">{rupees(resolved.closingBalance ?? 0)}</div>
            </div>
          </div>}

          {monthCounts.length > 0 && (
            <div className="text-xs">
              <span className="text-ink-soft">Rows by month: </span>
              {monthCounts.map(([m, c]) => (
                <span key={m} className={`inline-block mr-1.5 mb-1 px-1.5 py-0.5 rounded ${monthCounts.length > 1 ? 'bg-warn-soft text-warn' : 'bg-surface-alt text-ink-soft'}`}>
                  {m}: {c}
                </span>
              ))}
              {monthCounts.length > 1 && (
                <span className="block mt-0.5 text-warn">
                  ⚠ This file spans multiple months — each row is filed under its own month automatically. If a month here looks wrong, check the file.
                </span>
              )}
            </div>
          )}

          <div className="flex items-center justify-between pt-1 gap-3">
            <button type="button" onClick={discardDraft}
              className="text-xs text-ink-faint hover:text-bad underline whitespace-nowrap">Discard upload</button>
            <div className="flex items-center gap-3">
              <span className="text-xs">
                {committed
                  ? <span className="text-good font-medium">Committed — upload a new file or Discard to start another</span>
                  : !accountLabel.trim()
                    ? <span className="text-warn font-medium">Pick Bank account above to enable {resolved ? 'Commit' : 'Parse and Commit'}</span>
                    : busy
                      ? <span className="text-ink-soft">Reading the statement with AI — a full month can take up to ~90 seconds. Keep this tab open.</span>
                      : <span className="text-ink-faint">{resolved && lines.length === 0 ? 'No lines parsed.' : `${resolved ? 'Commit' : 'Parse and Commit'} to save, then tag below.`}</span>}
              </span>
              <button onClick={commit} disabled={!canCommit}
                className="bg-good text-white rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-40 whitespace-nowrap">
                {busy ? `Parsing… ${elapsed}s` : committing ? 'Committing…' : committed ? 'Committed ✓' : resolved ? 'Commit' : 'Parse and Commit'}
              </button>
            </div>
          </div>
          {commitMsg && <p className="text-sm text-good">{commitMsg}</p>}
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Region 3: month view — per-account balances, category totals, sanity check,
// cash-on-hand handshake, exports.
// ─────────────────────────────────────────────────────────────────────────────
function MonthView({ month, onMonthChange, refreshKey, declaredAccounts, incomeCats, expenseCats }: {
  month: string; onMonthChange: (m: string) => void; refreshKey: number; declaredAccounts: string[]
  incomeCats: Category[]; expenseCats: Category[]
}) {
  const ro = useReadOnly()
  const [agg, setAgg] = useState<MonthAggregate | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [handshakeBusy, setHandshakeBusy] = useState(false)
  const [downloadBusy, setDownloadBusy] = useState<string | null>(null)
  // Which committed account is expanded to show its stored transaction rows (one at a time).
  const [expandedId, setExpandedId] = useState<string | null>(null)

  // `quiet`: refresh the totals in place without the "Loading…" swap. A save from the open
  // statement editor uses it — swapping the table out unmounted the editor and threw away the
  // operator's filters, sort, page and scroll (Tahsin 2026-11-03).
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    setErr('')
    try {
      const a = await fetchMonthAggregate(month)
      setAgg(a)
    } catch (e) {
      setErr(apiErrorMessage(e))
      if (!quiet) setAgg(null)
    } finally {
      if (!quiet) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month])
  useEffect(() => { load() }, [load, refreshKey])

  const shift = (delta: number) => {
    const [y, m] = month.split('-').map(Number)
    const d = new Date(Date.UTC(y, m - 1 + delta, 1))
    onMonthChange(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }

  async function handshake() {
    if (!agg) return
    const sum = rupees(agg.closingSum)
    if (!confirm(`Re-zero cash on hand to ${sum} — the sum of committed closing balances for ${month}?`)) return
    setHandshakeBusy(true)
    try {
      await runHandshake(month)
      alert('Cash on hand updated.')
    } catch (e) {
      alert(apiErrorMessage(e))
    } finally {
      setHandshakeBusy(false)
    }
  }

  async function download(kind: 'summary' | 'ledger', format: 'pdf' | 'csv') {
    const key = `${kind}-${format}`
    setDownloadBusy(key)
    try {
      // exportUrl() returns a path only — fetch it with the auth header via apiGetBlob (not
      // window.location, which would drop the Authorization header and 401).
      const blob = await apiGetBlob(exportUrl(month, kind, format))
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `statement-${month}-${kind}.${format}`
      document.body.appendChild(a); a.click(); a.remove()
      URL.revokeObjectURL(url)
    } catch {
      alert("Couldn't download that file — try again.")
    } finally {
      setDownloadBusy(null)
    }
  }

  return (
    <div className="bg-surface rounded-lg shadow-sm p-4 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-ink-soft">View and Tag Records</p>
        <div className="flex items-center gap-1">
          <button onClick={() => shift(-1)} className="text-ink-faint hover:text-ink-soft px-2 text-lg leading-none">‹</button>
          <input type="month" value={month} onChange={e => onMonthChange(e.target.value)}
            className="border border-line rounded-lg px-2 py-1 text-sm" />
          <button onClick={() => shift(1)} className="text-ink-faint hover:text-ink-soft px-2 text-lg leading-none">›</button>
        </div>
      </div>

      {loading && <p className="text-sm text-ink-faint">Loading…</p>}
      {!loading && err && <p className="text-sm text-bad">{err}</p>}

      {!loading && !err && agg && (
        <>
          {agg.accounts.length === 0 ? (
            <p className="text-sm text-ink-faint">No committed statements for this month yet{declaredAccounts.length ? ` — nothing uploaded for ${declaredAccounts.join(', ')}` : ''}.</p>
          ) : (
            <div className="border border-line-soft rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-surface-alt">
                  <tr>
                    <th className="text-left text-xs font-medium text-ink-soft px-3 py-2">Account</th>
                    <th className="text-right text-xs font-medium text-ink-soft px-3 py-2">Opening</th>
                    <th className="text-right text-xs font-medium text-ink-soft px-3 py-2">Closing</th>
                  </tr>
                </thead>
                <tbody>
                  {agg.accounts.map(a => {
                    const open = expandedId === a.id
                    return (
                      <Fragment key={a.id}>
                        <tr className="border-t border-line-soft cursor-pointer hover:bg-surface-alt"
                          onClick={() => setExpandedId(open ? null : a.id)}>
                          <td className="px-3 py-1.5">
                            <span className="mr-1.5 inline-block w-3 text-ink-faint">{open ? '▾' : '▸'}</span>
                            {a.accountLabel}
                            <span className="ml-2 text-xs text-ink-faint">{a.lineCount} row{a.lineCount === 1 ? '' : 's'}</span>
                          </td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{rupees(a.openingBalance)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{rupees(a.closingBalance)}</td>
                        </tr>
                        {a.coverage && (
                          <tr>
                            <td colSpan={3} className="px-3 pb-2 pt-0">
                              <CoverageStrip month={month} coverage={a.coverage} />
                            </td>
                          </tr>
                        )}
                        {open && (
                          <tr>
                            <td colSpan={3} className="p-0">
                              <CommittedStatementEditor id={a.id} incomeCats={incomeCats} expenseCats={expenseCats} onSaved={() => load(true)} />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                  {/* Declared accounts with nothing uploaded for this month at all. */}
                  {declaredAccounts.filter(l => !agg.accounts.some(a => a.accountLabel.toLowerCase() === l.toLowerCase())).map(l => (
                    <tr key={`missing-${l}`} className="border-t border-line-soft">
                      <td colSpan={3} className="px-3 py-1.5">
                        <span className="mr-1.5 inline-block w-3" />{l}
                        <span className="ml-2 text-xs text-warn">No statement uploaded for this month</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <CategoryTotals title="Money in" tone="green" data={agg.byCategory.in} sum={agg.inSum} untagged={agg.untagged.in} />
            <CategoryTotals title="Money out" tone="red" data={agg.byCategory.out} sum={agg.outSum} untagged={agg.untagged.out} />
          </div>

          <div className={`rounded-lg p-3 flex items-center justify-between ${agg.match ? 'bg-good-soft' : 'bg-warn-soft'}`}>
            <span className="text-sm text-ink-soft">
              MFlow {rupees(agg.mflowNet)} · Bank {rupees(agg.bankNet)} · Δ {rupees(agg.delta)}
            </span>
            <span className={`text-base font-semibold ${agg.match ? 'text-good' : 'text-warn'}`}>
              {agg.match ? '✓' : '⚠'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {!ro && <><button onClick={handshake} disabled={handshakeBusy || agg.accounts.length === 0}
              className="border border-line text-ink-soft rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-40">
              {handshakeBusy ? 'Re-zeroing…' : 'Re-zero cash on hand'}
            </button>
            <span className="text-ink-faint hidden sm:inline">|</span></>}
            {(['summary', 'ledger'] as const).flatMap(kind =>
              (['csv', 'pdf'] as const).map(format => {
                const key = `${kind}-${format}`
                return (
                  <button key={key} onClick={() => download(kind, format)} disabled={downloadBusy === key}
                    className="text-xs font-medium text-ink-soft border border-line rounded-lg px-2.5 py-1.5 hover:bg-surface-alt disabled:opacity-40">
                    {downloadBusy === key ? '…' : `${kind === 'summary' ? 'Summary' : 'Ledger'} ${format.toUpperCase()}`}
                  </button>
                )
              }),
            )}
          </div>
          <p className="text-xs text-ink-soft">
            Re-zero cash on hand sets MFlow's cash to the bank's month-end balance — do this once the month's statements are all committed (Δ badge green).
          </p>
        </>
      )}
    </div>
  )
}

// One square per day of the month for an account, so it's visible at a glance which days are in.
// Green = has rows. Red = the bank's running balance jumps just before this day → transactions are
// definitely missing. Amber = not covered by any upload yet (after the last uploaded day, or before
// the first one when the opening balance doesn't connect). Grey = inside the uploaded span with no
// rows — a quiet day, not a gap (the balance proves nothing went missing). Future days are blank.
function CoverageStrip({ month, coverage }: { month: string; coverage: MonthCoverage }) {
  const [y, m] = month.split('-').map(Number)
  const nDays = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const breakOn = new Map(coverage.breaks.map(b => [b.day, b]))
  const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' })
  // Days before the first upload count as covered only if the opening balance provably connects.
  const headConnected = coverage.balanceChecked && !!coverage.firstDay && !breakOn.has(coverage.firstDay)
  const cells = Array.from({ length: nDays }, (_, i) => {
    const day = `${month}-${String(i + 1).padStart(2, '0')}`
    const rows = coverage.days[day] ?? 0
    const br = breakOn.get(day)
    let tone: string, title: string
    if (day > today) { tone = 'bg-transparent border border-line-soft'; title = `${short(day)} — not yet` }
    else if (br) { tone = 'bg-bad'; title = `${short(day)}: ${rows} row${rows === 1 ? '' : 's'} — but the balance jumps from ${rupees(br.expected)} to ${rupees(br.found)} just before this day. Transactions are missing${br.after ? ` between ${short(br.after)} and ${short(day)}` : ' before this day'}.` }
    else if (rows) { tone = 'bg-good'; title = `${short(day)}: ${rows} row${rows === 1 ? '' : 's'}` }
    else if (!coverage.firstDay || (coverage.lastDay && day > coverage.lastDay) || (day < coverage.firstDay && !headConnected)) { tone = 'bg-warn'; title = `${short(day)} — not in any upload yet` }
    else { tone = 'bg-line'; title = `${short(day)} — no transactions${coverage.balanceChecked ? ' (balance connects, nothing missing)' : ''}` }
    return { day, tone, title }
  })
  const lastCovered = coverage.lastDay
  const endOfData = today < `${month}-${String(nDays).padStart(2, '0')}` ? today : `${month}-${String(nDays).padStart(2, '0')}`
  const tailMissing = !!lastCovered && lastCovered < endOfData
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-[3px]">
        {cells.map(c => <span key={c.day} title={c.title} className={`inline-block h-3.5 w-3.5 rounded-sm ${c.tone}`} />)}
      </div>
      <p className="text-[11px] text-ink-faint">
        {coverage.firstDay && lastCovered ? <>Uploaded {short(coverage.firstDay)} – {short(lastCovered)}</> : 'No dated rows'}
        {tailMissing && <span className="text-warn"> · nothing after {short(lastCovered!)} yet</span>}
        {coverage.breaks.length > 0 && <span className="text-bad"> · {coverage.breaks.length} gap{coverage.breaks.length === 1 ? '' : 's'} — the balance jumps, transactions missing (hover red days)</span>}
        {!coverage.balanceChecked && <span> · no running balance in this file, so gaps can't be detected — only empty days</span>}
      </p>
    </div>
  )
}

// The committed transaction rows for one account, fetched on demand when its month-view row is
// expanded. FULL PARITY with the upload review: the SAME LineGridEditor (filters, search, amount/
// date range, bulk multi-select, per-row category edit, pagination) drives it — so the data stays
// as viewable + editable later as it was at upload time. Tag edits persist via retagStatement
// (PATCH /:id/lines), which re-derives the month totals + sanity line, so onSaved reloads the month.
function CommittedStatementEditor({ id, incomeCats, expenseCats, onSaved }: {
  id: string; incomeCats: Category[]; expenseCats: Category[]; onSaved: () => void
}) {
  const ro = useReadOnly()
  const [lines, setLines] = useState<GridLine[] | null>(null)
  const [err, setErr] = useState('')
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState('')
  const [dirty, setDirty] = useState(false)
  // Editable opening/closing balance — a parser miss on the opening balance breaks the cash-flow
  // tie-out with no other way to fix it. Buffered as strings so the inputs type cleanly.
  const [opening, setOpening] = useState('')
  const [closing, setClosing] = useState('')
  const [balBase, setBalBase] = useState({ opening: 0, closing: 0 })
  const [savingBal, setSavingBal] = useState(false)
  const [balMsg, setBalMsg] = useState('')
  // Read-only by default — these are meant to come from the parse, not from the operator. The
  // editable form is a rare-case fallback (a genuine parser miss), not a step every statement needs.
  const [editingBal, setEditingBal] = useState(false)
  useEffect(() => {
    let live = true
    setLines(null); setErr(''); setMsg(''); setDirty(false); setBalMsg(''); setEditingBal(false)
    fetchStatement(id)
      .then(r => {
        if (!live) return
        // index = array position — the key the retag endpoint applies tags by.
        setLines(r.statement.lines.map((l, i) => ({
          index: i, date: l.date, description: l.description, counterparty: l.counterparty,
          direction: l.direction, amount: l.amount, categoryKey: l.categoryKey,
        })))
        setOpening(String(r.statement.openingBalance))
        setClosing(String(r.statement.closingBalance))
        setBalBase({ opening: r.statement.openingBalance, closing: r.statement.closingBalance })
      })
      .catch(e => { if (live) setErr(apiErrorMessage(e)) })
    return () => { live = false }
  }, [id])

  const balDirty = Number(opening) !== balBase.opening || Number(closing) !== balBase.closing
  const balValid = opening.trim() !== '' && closing.trim() !== '' && Number.isFinite(Number(opening)) && Number.isFinite(Number(closing))
  async function saveBalances() {
    if (!balValid) return
    setSavingBal(true); setBalMsg('')
    try {
      const r = await updateBalances(id, Number(opening), Number(closing))
      setBalBase({ opening: r.openingBalance, closing: r.closingBalance })
      setBalMsg('Balances updated — the cash-flow tie-out will use these.')
      onSaved()
    } catch (e) { setBalMsg(apiErrorMessage(e)) } finally { setSavingBal(false) }
  }

  const applyTag = (indices: number[], categoryKey: string | null) => {
    setMsg(''); setDirty(true)
    const idx = new Set(indices)
    setLines(ls => (ls ? ls.map(l => (idx.has(l.index) ? { ...l, categoryKey } : l)) : ls))
  }
  async function save() {
    if (!lines) return
    setSaving(true); setErr(''); setMsg('')
    try {
      await retagStatement(id, lines.map(l => ({ index: l.index, categoryKey: l.categoryKey ?? '' })))
      setDirty(false); setMsg('Saved — the month totals and reconciliation updated too.')
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)) } finally { setSaving(false) }
  }

  if (err) return <p className="px-3 py-2 text-xs text-bad">{err}</p>
  if (!lines) return <p className="px-3 py-2 text-xs text-ink-faint">Loading rows…</p>
  if (!lines.length) return <p className="px-3 py-2 text-xs text-ink-faint">No rows in this statement.</p>
  const untagged = lines.filter(l => !l.categoryKey).length
  return (
    <div className="bg-surface-alt border-t border-line p-3 space-y-3">
      {/* Opening/closing balance — read from the upload by default. The editable form is a fallback
          for a genuine parser miss, not a step every statement needs, so it stays collapsed. */}
      {editingBal ? (
        <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-surface px-3 py-2">
          <label className="text-xs text-ink-soft">Opening balance
            <input type="number" inputMode="decimal" value={opening} onChange={e => setOpening(e.target.value)} disabled={savingBal}
              className="mt-0.5 block w-36 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" />
          </label>
          <label className="text-xs text-ink-soft">Closing balance
            <input type="number" inputMode="decimal" value={closing} onChange={e => setClosing(e.target.value)} disabled={savingBal}
              className="mt-0.5 block w-36 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" />
          </label>
          <button type="button" onClick={saveBalances} disabled={!balDirty || !balValid || savingBal}
            className="border border-good text-good rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-40">
            {savingBal ? 'Saving…' : 'Save balances'}
          </button>
          <button type="button" onClick={() => { setOpening(String(balBase.opening)); setClosing(String(balBase.closing)); setBalMsg(''); setEditingBal(false) }}
            className="text-xs text-ink-faint hover:text-ink-soft">Cancel</button>
          {balMsg && <span className="text-xs text-good">{balMsg}</span>}
          <span className="basis-full text-[11px] text-ink-faint">Correct these if the upload mis-read them (e.g. opening balance parsed as ₹0). Only the balances change — transaction rows are untouched.</span>
        </div>
      ) : (
        <div className="flex items-center gap-3 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
          <span className="text-ink-soft">Opening <span className="font-semibold text-ink tabular-nums">{rupees(balBase.opening)}</span></span>
          <span className="text-ink-soft">Closing <span className="font-semibold text-ink tabular-nums">{rupees(balBase.closing)}</span></span>
          {!ro && <button type="button" onClick={() => setEditingBal(true)} className="ml-auto text-xs text-accent hover:text-accent">Correct this</button>}
          {balMsg && <span className="text-xs text-good">{balMsg}</span>}
        </div>
      )}
      <LineGridEditor lines={lines} onTag={applyTag} incomeCats={incomeCats} expenseCats={expenseCats} />
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-ink-faint">{untagged > 0 ? `${untagged} untagged` : 'All rows tagged'}</span>
        {msg && <span className="text-xs text-good">{msg}</span>}
        {err && <span className="text-xs text-bad">{err}</span>}
        {!ro && <button type="button" onClick={save} disabled={!dirty || saving}
          className="ml-auto bg-good text-white rounded-lg px-4 py-1.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Save changes'}
        </button>}
      </div>
    </div>
  )
}

function CategoryTotals({ title, tone, data, sum, untagged }: {
  title: string; tone: 'green' | 'red'; data: Record<string, { label: string; amount: number }>; sum: number
  untagged: { count: number; amount: number }
}) {
  const rows = Object.values(data).sort((a, b) => b.amount - a.amount)
  // Share of this section's total (transfers already excluded from both), so categories + untagged add to ~100%.
  const pct = (amount: number) => {
    if (!(sum > 0)) return ''
    const p = (amount / sum) * 100
    return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`
  }
  return (
    <div className="border border-line-soft rounded-lg p-3">
      <div className="flex justify-between text-sm font-semibold mb-1.5">
        <span>{title}</span>
        <span className={`tabular-nums ${tone === 'green' ? 'text-good' : 'text-bad'}`}>{rupees(sum)}</span>
      </div>
      {rows.length === 0 && untagged.count === 0 ? (
        <p className="text-xs text-ink-faint">No lines.</p>
      ) : (
        <div className="space-y-1">
          {rows.map((r, i) => (
            <div key={i} className="flex justify-between text-xs text-ink-soft">
              <span className="truncate">{r.label}</span>
              <span className="tabular-nums whitespace-nowrap">{rupees(r.amount)}<span className="inline-block w-10 text-right text-ink-faint">{pct(r.amount)}</span></span>
            </div>
          ))}
          {/* Untagged remainder — makes the section reconcile (categories + untagged = total) and
              flags money that still needs a category. Expand the account below to tag those rows. */}
          {untagged.count > 0 && (
            <div className="flex justify-between text-xs text-warn border-t border-warn pt-1 mt-1">
              <span className="truncate">⚠ Untagged · {untagged.count} line{untagged.count === 1 ? '' : 's'}</span>
              <span className="tabular-nums whitespace-nowrap">{rupees(untagged.amount)}<span className="inline-block w-10 text-right">{pct(untagged.amount)}</span></span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
