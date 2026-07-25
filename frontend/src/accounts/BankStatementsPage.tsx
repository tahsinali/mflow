import { Fragment, useCallback, useEffect, useState } from 'react'
import { apiGetBlob, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadBankStatementFile } from '../photos/uploadPhoto'
import {
  resolveStatement, commitStatement, fetchMonthAggregate, fetchStatement, fetchCategories, runHandshake, exportUrl,
  type ResolveResult, type ResolvedLine, type MonthAggregate, type CommittedLine,
} from './bankStatementApi'

// Monthly bank statement → upload/parse → tag each line against the org's income/expense category
// chart → commit → month view with the MFlow-vs-bank sanity check → optional cash-on-hand handshake
// + CSV/PDF exports. Money-gated like the rest of accounts/* (plant_manager + accountant only) — the
// backend enforces this via hasMoneyAccess on every /bank-statements route; this page mirrors that
// client-side so the wrong role sees a plain message instead of a flash of 403s.

const MONEY_ROLES = ['plant_manager', 'accountant']
const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: '2-digit' }) : '—'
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
  const orgId = user?.orgId ?? ''
  const isMoney = (user?.roles ?? []).some(r => MONEY_ROLES.includes(r))

  const [expenseCats, setExpenseCats] = useState<Category[]>([])
  const [incomeCats, setIncomeCats] = useState<Category[]>([])
  const [catsErr, setCatsErr] = useState(false)
  const [priorLabels, setPriorLabels] = useState<string[]>([])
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
  }, [isMoney])

  if (!isMoney) {
    return (
      <div className="min-h-screen bg-gray-50 p-4 max-w-3xl mx-auto">
        <h1 className="font-semibold text-gray-900">Bank Statements</h1>
        <p className="mt-3 text-sm text-red-600">Bank Statements are visible to the plant manager and accountant only.</p>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-4xl mx-auto space-y-4">
      <div>
        <h1 className="font-semibold text-gray-900 text-xl">Bank Statements</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Upload a monthly statement, tag each line against the category chart, then reconcile against MFlow's own books.
        </p>
      </div>
      {catsErr && (
        <p className="text-xs text-amber-600">
          Could not load the category list — lines can still be committed untagged and tagged later.
        </p>
      )}

      <UploadReview
        orgId={orgId}
        expenseCats={expenseCats}
        incomeCats={incomeCats}
        priorLabels={priorLabels}
        onCommitted={(month, accountLabel) => {
          setPriorLabels(p => (p.includes(accountLabel) ? p : [...p, accountLabel]))
          setViewMonth(month)
          setRefreshKey(k => k + 1)
        }}
      />

      <MonthView
        month={viewMonth}
        onMonthChange={setViewMonth}
        refreshKey={refreshKey}
        onAccounts={labels => setPriorLabels(p => Array.from(new Set([...p, ...labels])))}
      />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Region 1 + 2: upload → resolve/parse → review + tag → commit
// ─────────────────────────────────────────────────────────────────────────────
function UploadReview({ orgId, expenseCats, incomeCats, priorLabels, onCommitted }: {
  orgId: string; expenseCats: Category[]; incomeCats: Category[]; priorLabels: string[]
  onCommitted: (month: string, accountLabel: string) => void
}) {
  // Restore an in-progress upload (parsed lines + taggings) after a refresh so the expensive Claude
  // parse never has to re-run and no tokens are spent again. Persisted in localStorage per org,
  // dropped on commit or after 7 days — matching the server parse-cache TTL, past which a restored
  // draft couldn't be committed anyway.
  const draftKey = `bankStmtDraft:${orgId}`
  const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000
  const loadDraft = (): { resolved: ResolveResult; lines: ResolvedLine[]; month: string; accountLabel: string; savedAt: number } | null => {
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

  // The parse is a single ~60–120s request with no incremental signal, so a true progress bar isn't
  // possible — instead tick an elapsed-seconds counter so the operator can see it's working, not stuck.
  useEffect(() => {
    if (!busy) { setElapsed(0); return }
    const started = Date.now()
    const id = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(id)
  }, [busy])
  const [month, setMonth] = useState(initialDraft?.month ?? '')
  const [accountLabel, setAccountLabel] = useState(initialDraft?.accountLabel ?? '')
  const [lines, setLines] = useState<ResolvedLine[]>(initialDraft?.lines ?? [])
  const [committing, setCommitting] = useState(false)
  const [commitMsg, setCommitMsg] = useState('')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [untaggedOnly, setUntaggedOnly] = useState(false)
  const [cpSearch, setCpSearch] = useState('')
  const [catSearch, setCatSearch] = useState('')
  const [minAmt, setMinAmt] = useState('')
  const [maxAmt, setMaxAmt] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [amountSort, setAmountSort] = useState<'none' | 'asc' | 'desc'>('none')

  const catsFor = (dir: 'in' | 'out') => (dir === 'in' ? incomeCats : expenseCats)

  // Persist the working draft on every change so a refresh restores it. It lives until the user
  // Discards it or uploads a different file — NOT cleared on commit, since committing is just
  // "save progress" (idempotent upsert) and the operator often commits repeatedly while tagging.
  useEffect(() => {
    try {
      if (resolved)
        localStorage.setItem(draftKey, JSON.stringify({ resolved, lines, month, accountLabel, savedAt: Date.now() }))
      else localStorage.removeItem(draftKey)
    } catch { /* storage full/disabled — non-fatal, just loses refresh-safety */ }
  }, [resolved, lines, month, accountLabel, draftKey])

  const discardDraft = () => {
    if (!confirm('Discard this upload and its tagging? Anything you already committed stays saved — this only clears the in-progress upload.')) return
    setResolved(null); setLines([]); setMonth(''); setAccountLabel(''); setRestored(false); setCommitMsg('')
    try { localStorage.removeItem(draftKey) } catch { /* noop */ }
  }

  async function onFile(f: File | null) {
    if (!f) return
    setBusy(true); setErr(''); setCommitMsg(''); setResolved(null); setLines([]); setRestored(false)
    try {
      const [fileUrl, dataBase64] = await Promise.all([
        uploadBankStatementFile(f, orgId),
        toBase64(f),
      ])
      const r = await resolveStatement(dataBase64, f.type || 'text/csv', fileUrl)
      setResolved(r)
      setMonth(r.month ?? '')
      setAccountLabel(r.accountLabel ?? '')
      setLines(r.lines)
      setPage(0)
      setSelected(new Set())
      setUntaggedOnly(false)
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const setLineCategory = (index: number, categoryKey: string) => {
    setCommitMsg('')
    setLines(ls => ls.map(l => (l.index === index ? { ...l, categoryKey: categoryKey || null } : l)))
  }

  const tagAllFromCounterparty = (line: ResolvedLine) => {
    if (!line.counterparty || !line.categoryKey) return
    setCommitMsg('')
    setLines(ls => ls.map(l =>
      l.counterparty === line.counterparty && l.direction === line.direction
        ? { ...l, categoryKey: line.categoryKey }
        : l,
    ))
  }

  const untaggedCount = lines.filter(l => !l.categoryKey).length
  const canCommit = !!resolved && !!month.trim() && !!accountLabel.trim() && !committing

  // Category label for a line (for the category search + so filtering matches what the user sees).
  const catLabelOf = (l: ResolvedLine) =>
    l.categoryKey ? (catsFor(l.direction).find(c => c.key === l.categoryKey)?.label ?? '') : ''
  // Line date as YYYY-MM-DD for range comparison ('' when the parse couldn't read a date).
  const dateOf = (l: ResolvedLine) => (l.date ? new Date(l.date).toISOString().slice(0, 10) : '')

  // "Show untagged only" narrows the review to what Claude couldn't pre-tag — the residual you
  // actually have to touch. On top of that: free-text search on counterparty (also matches the raw
  // description) and category, an amount range (min/max, Indian shorthand via parseAmt), a date
  // range, and an optional amount sort. Pagination runs over this filtered+sorted set; selection is
  // by line.index so it survives every filter/sort change. Rows with no readable date are excluded
  // once a date bound is set (can't confirm they fall in range).
  const cpq = cpSearch.trim().toLowerCase()
  const catq = catSearch.trim().toLowerCase()
  const minV = parseAmt(minAmt)
  const maxV = parseAmt(maxAmt)
  let displayLines = lines
  if (untaggedOnly) displayLines = displayLines.filter(l => !l.categoryKey)
  if (cpq) displayLines = displayLines.filter(l =>
    (l.counterparty ?? '').toLowerCase().includes(cpq) || l.description.toLowerCase().includes(cpq))
  if (catq) displayLines = displayLines.filter(l => catLabelOf(l).toLowerCase().includes(catq))
  if (minV !== null) displayLines = displayLines.filter(l => l.amount >= minV)
  if (maxV !== null) displayLines = displayLines.filter(l => l.amount <= maxV)
  if (fromDate) displayLines = displayLines.filter(l => dateOf(l) !== '' && dateOf(l) >= fromDate)
  if (toDate) displayLines = displayLines.filter(l => dateOf(l) !== '' && dateOf(l) <= toDate)
  if (amountSort !== 'none') displayLines = [...displayLines].sort((a, b) =>
    amountSort === 'asc' ? a.amount - b.amount : b.amount - a.amount)
  const filtersActive = untaggedOnly || !!cpq || !!catq || minAmt.trim() !== '' || maxAmt.trim() !== ''
    || !!fromDate || !!toDate || amountSort !== 'none'
  const clearFilters = () => {
    setUntaggedOnly(false); setCpSearch(''); setCatSearch(''); setMinAmt(''); setMaxAmt('')
    setFromDate(''); setToDate(''); setAmountSort('none'); setPage(0)
  }
  const cycleAmountSort = () => { setAmountSort(s => (s === 'none' ? 'desc' : s === 'desc' ? 'asc' : 'none')); setPage(0) }
  // Totals for the current view, split by direction so a mixed in/out view isn't summed misleadingly.
  const shownIn = displayLines.reduce((s, l) => s + (l.direction === 'in' ? l.amount : 0), 0)
  const shownOut = displayLines.reduce((s, l) => s + (l.direction === 'out' ? l.amount : 0), 0)

  // Client-side pagination: a full month can be hundreds of rows, each with its own
  // category <select> — mounting them all at once is slow. Show one page at a time.
  const PAGE_SIZE = 50
  const pageCount = Math.max(1, Math.ceil(displayLines.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const visibleLines = displayLines.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  // Multi-select → bulk apply: the cleanup tool for the residual. Selection is by line index so it
  // survives paging and filtering. Applying a category only touches rows whose direction matches
  // the chosen category (an income key can't tag a debit), so a mixed selection is safe.
  const toggleRow = (index: number) => setSelected(s => { const n = new Set(s); n.has(index) ? n.delete(index) : n.add(index); return n })
  const pageAllSelected = visibleLines.length > 0 && visibleLines.every(l => selected.has(l.index))
  const togglePage = () => setSelected(s => {
    const n = new Set(s)
    if (pageAllSelected) visibleLines.forEach(l => n.delete(l.index))
    else visibleLines.forEach(l => n.add(l.index))
    return n
  })
  const applyToSelected = (categoryKey: string) => {
    if (!categoryKey) return
    const dir: 'in' | 'out' = incomeCats.some(c => c.key === categoryKey) ? 'in' : 'out'
    setCommitMsg('')
    setLines(ls => ls.map(l => (selected.has(l.index) && l.direction === dir ? { ...l, categoryKey } : l)))
    setSelected(new Set())
  }

  async function commit() {
    if (!resolved) return
    setCommitting(true); setErr(''); setCommitMsg('')
    try {
      await commitStatement({
        fileHash: resolved.fileHash,
        month: month.trim(),
        accountLabel: accountLabel.trim(),
        openingBalance: resolved.openingBalance ?? 0,
        closingBalance: resolved.closingBalance ?? 0,
        lines: lines.map(l => ({ index: l.index, categoryKey: l.categoryKey ?? '' })),
      })
      setRestored(false)
      setCommitMsg('Saved — your upload stays open, so keep tagging and Commit again anytime. Use “Discard” when you’re done with it.')
      onCommitted(month.trim(), accountLabel.trim())
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally {
      setCommitting(false)
    }
  }

  return (
    <div className="bg-white rounded-lg shadow-sm p-4 space-y-3">
      <p className="text-sm font-medium text-gray-700">Upload a statement</p>
      <label className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium ${busy ? 'opacity-60' : 'cursor-pointer'}`}>
        {busy ? `Reading… ${elapsed}s` : 'Choose PDF or CSV'}
        <input
          type="file" accept=".pdf,.csv" className="hidden" disabled={busy}
          onChange={e => { const f = e.target.files?.[0] ?? null; e.target.value = ''; onFile(f) }}
        />
      </label>
      {busy && (
        <p className="text-sm text-gray-500">
          Reading the statement with AI — a full month can take up to ~90 seconds. Please keep this tab open.
        </p>
      )}
      {err && <p className="text-sm text-red-600">{err}</p>}

      {restored && resolved && (
        <div className="flex items-center justify-between gap-2 text-sm bg-blue-50 border border-blue-100 rounded-lg px-3 py-2">
          <span className="text-blue-800">Restored your in-progress upload — no re-parse needed. Finish tagging and Commit, or discard to start over.</span>
          <button type="button" onClick={discardDraft} className="text-xs text-blue-700 underline hover:text-blue-900 whitespace-nowrap">Discard</button>
        </div>
      )}

      {resolved && (
        <div className="space-y-3 pt-3 border-t border-gray-100">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <label className="block text-sm col-span-1 sm:col-span-1">
              <span className="text-gray-600">Month</span>
              <input type="month" value={month} onChange={e => { setMonth(e.target.value); setCommitMsg('') }}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
            <label className="block text-sm col-span-1 sm:col-span-1">
              <span className="text-gray-600">Account</span>
              <input value={accountLabel} list="prior-account-labels" placeholder="e.g. HDFC current a/c"
                onChange={e => { setAccountLabel(e.target.value); setCommitMsg('') }}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              <datalist id="prior-account-labels">
                {priorLabels.map(l => <option key={l} value={l} />)}
              </datalist>
            </label>
            <div className="text-sm">
              <span className="text-gray-500">Opening balance</span>
              <div className="mt-1 font-semibold tabular-nums">{rupees(resolved.openingBalance ?? 0)}</div>
            </div>
            <div className="text-sm">
              <span className="text-gray-500">Closing balance</span>
              <div className="mt-1 font-semibold tabular-nums">{rupees(resolved.closingBalance ?? 0)}</div>
            </div>
          </div>

          {resolved.unrecognizedCategories.length > 0 && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
              {resolved.unrecognizedCategories.length} categor{resolved.unrecognizedCategories.length === 1 ? 'y' : 'ies'} in your file
              {resolved.unrecognizedCategories.length === 1 ? " isn't" : " aren't"} in the chart yet, so those rows are untagged:{' '}
              <span className="font-medium">{resolved.unrecognizedCategories.join(', ')}</span>. Add them under System Admin → categories and
              re-upload, or tag those rows below.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <label className="inline-flex items-center gap-1.5 text-gray-600">
              <input type="checkbox" checked={untaggedOnly}
                onChange={e => { setUntaggedOnly(e.target.checked); setPage(0); setSelected(new Set()) }} />
              Show untagged only{untaggedCount > 0 ? ` (${untaggedCount})` : ''}
            </label>
            {selected.size > 0 && (
              <div className="inline-flex items-center gap-2">
                <span className="text-gray-500">{selected.size} selected — tag as</span>
                <select value="" onChange={e => applyToSelected(e.target.value)}
                  className="border border-gray-200 rounded-lg px-2 py-1 text-xs bg-white">
                  <option value="">choose…</option>
                  <optgroup label="Money in">
                    {incomeCats.map(c => <option key={c.key} value={c.key}>{c.label}{c.isTransfer ? ' (transfer)' : ''}</option>)}
                  </optgroup>
                  <optgroup label="Money out">
                    {expenseCats.map(c => <option key={c.key} value={c.key}>{c.label}{c.isTransfer ? ' (transfer)' : ''}</option>)}
                  </optgroup>
                </select>
                <button type="button" onClick={() => setSelected(new Set())}
                  className="text-xs text-gray-400 hover:text-gray-600">clear</button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col text-xs text-gray-500">
              Search counterparty
              <input value={cpSearch} onChange={e => { setCpSearch(e.target.value); setPage(0) }}
                placeholder="name or description" className="mt-0.5 border border-gray-200 rounded-lg px-2 py-1 text-sm w-44" />
            </label>
            <label className="flex flex-col text-xs text-gray-500">
              Search category
              <input value={catSearch} onChange={e => { setCatSearch(e.target.value); setPage(0) }}
                placeholder="e.g. Delivery" className="mt-0.5 border border-gray-200 rounded-lg px-2 py-1 text-sm w-40" />
            </label>
            <label className="flex flex-col text-xs text-gray-500">
              Min amount
              <input value={minAmt} onChange={e => { setMinAmt(e.target.value); setPage(0) }}
                placeholder="e.g. 1L" className="mt-0.5 border border-gray-200 rounded-lg px-2 py-1 text-sm w-24 tabular-nums" />
            </label>
            <label className="flex flex-col text-xs text-gray-500">
              Max amount
              <input value={maxAmt} onChange={e => { setMaxAmt(e.target.value); setPage(0) }}
                placeholder="e.g. 5L" className="mt-0.5 border border-gray-200 rounded-lg px-2 py-1 text-sm w-24 tabular-nums" />
            </label>
            <label className="flex flex-col text-xs text-gray-500">
              From date
              <input type="date" value={fromDate} onChange={e => { setFromDate(e.target.value); setPage(0) }}
                className="mt-0.5 border border-gray-200 rounded-lg px-2 py-1 text-sm" />
            </label>
            <label className="flex flex-col text-xs text-gray-500">
              To date
              <input type="date" value={toDate} onChange={e => { setToDate(e.target.value); setPage(0) }}
                className="mt-0.5 border border-gray-200 rounded-lg px-2 py-1 text-sm" />
            </label>
            {filtersActive && (
              <button type="button" onClick={clearFilters}
                className="text-xs text-gray-500 hover:text-gray-800 underline pb-1.5">Clear filters</button>
            )}
          </div>

          {/* Running total for whatever the filters currently show — split by direction so a mixed
              in/out view is unambiguous. Reflects every search / amount / date filter above. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm bg-gray-50 rounded-lg px-3 py-2">
            <span className="text-gray-500 tabular-nums">{displayLines.length} shown</span>
            {shownIn > 0 && <span className="text-green-700 font-medium tabular-nums">+{rupees(shownIn)} in</span>}
            {shownOut > 0 && <span className="text-red-700 font-medium tabular-nums">−{rupees(shownOut)} out</span>}
            {shownIn > 0 && shownOut > 0 && (
              <span className="text-gray-600 tabular-nums">net {rupees(shownIn - shownOut)}</span>
            )}
            {displayLines.length === 0 && <span className="text-gray-400">nothing matches these filters</span>}
          </div>

          <div className="overflow-x-auto border border-gray-100 rounded-lg">
            <table className="w-full text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-2 py-2 w-8">
                    <input type="checkbox" aria-label="Select all on page" checked={pageAllSelected} onChange={togglePage} />
                  </th>
                  <th className="text-left text-xs font-medium text-gray-500 px-2 py-2">Date</th>
                  <th className="text-left text-xs font-medium text-gray-500 px-2 py-2">Description</th>
                  <th className="text-left text-xs font-medium text-gray-500 px-2 py-2">Counterparty</th>
                  <th className="text-right text-xs font-medium text-gray-500 px-2 py-2">
                    <button type="button" onClick={cycleAmountSort} className="inline-flex items-center gap-1 hover:text-gray-800"
                      title="Sort by amount">
                      Amount{amountSort === 'desc' ? ' ▼' : amountSort === 'asc' ? ' ▲' : ''}
                    </button>
                  </th>
                  <th className="text-left text-xs font-medium text-gray-500 px-2 py-2">Category</th>
                  <th className="px-2 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {visibleLines.map(l => (
                  <tr key={l.index} className={`border-t border-gray-100 align-top ${selected.has(l.index) ? 'bg-blue-50/50' : ''}`}>
                    <td className="px-2 py-1.5">
                      <input type="checkbox" aria-label="Select row" checked={selected.has(l.index)} onChange={() => toggleRow(l.index)} />
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap text-gray-600">{fmtDate(l.date)}</td>
                    <td className="px-2 py-1.5 text-gray-700 max-w-[220px] truncate" title={l.description}>{l.description}</td>
                    <td className="px-2 py-1.5 text-gray-500 max-w-[140px] truncate" title={l.counterparty ?? ''}>{l.counterparty ?? '—'}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium whitespace-nowrap ${l.direction === 'in' ? 'text-green-700' : 'text-red-700'}`}>
                      {l.direction === 'in' ? '+' : '−'}{rupees(l.amount)}
                    </td>
                    <td className="px-2 py-1.5">
                      <select value={l.categoryKey ?? ''} onChange={e => setLineCategory(l.index, e.target.value)}
                        className="border border-gray-200 rounded-lg px-2 py-1 text-xs bg-white">
                        <option value="">— untagged —</option>
                        {catsFor(l.direction).map(c => (
                          <option key={c.key} value={c.key}>{c.label}{c.isTransfer ? ' (transfer)' : ''}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      {l.counterparty && l.categoryKey && (
                        <button type="button" onClick={() => tagAllFromCounterparty(l)}
                          className="text-[11px] text-blue-600 hover:text-blue-800">
                          tag all "{l.counterparty}"
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {pageCount > 1 && (
            <div className="flex items-center justify-center gap-3 text-sm">
              <button type="button" onClick={() => setPage(p => Math.max(0, p - 1))} disabled={safePage === 0}
                className="border border-gray-200 rounded-lg px-3 py-1 disabled:opacity-40">Prev</button>
              <span className="text-gray-500 tabular-nums">
                Page {safePage + 1} of {pageCount}
                <span className="text-gray-400"> · rows {safePage * PAGE_SIZE + 1}–{Math.min(displayLines.length, safePage * PAGE_SIZE + PAGE_SIZE)} of {displayLines.length}</span>
              </span>
              <button type="button" onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))} disabled={safePage >= pageCount - 1}
                className="border border-gray-200 rounded-lg px-3 py-1 disabled:opacity-40">Next</button>
            </div>
          )}

          <div className="flex items-center justify-between pt-1 gap-3">
            <div className="flex items-center gap-3">
              <button type="button" onClick={discardDraft}
                className="text-xs text-gray-400 hover:text-red-600 underline whitespace-nowrap">Discard upload</button>
              <span className="text-xs">
                {resolved && (!month.trim() || !accountLabel.trim())
                  ? <span className="text-amber-600 font-medium">Enter Month &amp; Account above to enable Commit</span>
                  : <span className="text-gray-400">{lines.length === 0 ? 'No lines parsed.' : untaggedCount > 0 ? `${untaggedCount} untagged` : 'All lines tagged'}</span>}
              </span>
            </div>
            <button onClick={commit} disabled={!canCommit}
              className="bg-emerald-600 text-white rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-40 whitespace-nowrap">
              {committing ? 'Committing…' : 'Commit'}
            </button>
          </div>
          {commitMsg && <p className="text-sm text-emerald-700">{commitMsg}</p>}
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Region 3: month view — per-account balances, category totals, sanity check,
// cash-on-hand handshake, exports.
// ─────────────────────────────────────────────────────────────────────────────
function MonthView({ month, onMonthChange, refreshKey, onAccounts }: {
  month: string; onMonthChange: (m: string) => void; refreshKey: number
  onAccounts: (labels: string[]) => void
}) {
  const [agg, setAgg] = useState<MonthAggregate | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [handshakeBusy, setHandshakeBusy] = useState(false)
  const [downloadBusy, setDownloadBusy] = useState<string | null>(null)
  // Which committed account is expanded to show its stored transaction rows (one at a time).
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const a = await fetchMonthAggregate(month)
      setAgg(a)
      onAccounts(a.accounts.map(x => x.accountLabel))
    } catch (e) {
      setErr(apiErrorMessage(e))
      setAgg(null)
    } finally {
      setLoading(false)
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
    <div className="bg-white rounded-lg shadow-sm p-4 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-gray-700">Month view</p>
        <div className="flex items-center gap-1">
          <button onClick={() => shift(-1)} className="text-gray-400 hover:text-gray-700 px-2 text-lg leading-none">‹</button>
          <input type="month" value={month} onChange={e => onMonthChange(e.target.value)}
            className="border border-gray-200 rounded-lg px-2 py-1 text-sm" />
          <button onClick={() => shift(1)} className="text-gray-400 hover:text-gray-700 px-2 text-lg leading-none">›</button>
        </div>
      </div>

      {loading && <p className="text-sm text-gray-400">Loading…</p>}
      {!loading && err && <p className="text-sm text-red-600">{err}</p>}

      {!loading && !err && agg && (
        <>
          {agg.accounts.length === 0 ? (
            <p className="text-sm text-gray-400">No committed statements for this month yet.</p>
          ) : (
            <div className="overflow-x-auto border border-gray-100 rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Account</th>
                    <th className="text-right text-xs font-medium text-gray-500 px-3 py-2">Opening</th>
                    <th className="text-right text-xs font-medium text-gray-500 px-3 py-2">Closing</th>
                  </tr>
                </thead>
                <tbody>
                  {agg.accounts.map(a => {
                    const open = expandedId === a.id
                    return (
                      <Fragment key={a.id}>
                        <tr className="border-t border-gray-100 cursor-pointer hover:bg-gray-50"
                          onClick={() => setExpandedId(open ? null : a.id)}>
                          <td className="px-3 py-1.5">
                            <span className="mr-1.5 inline-block w-3 text-gray-400">{open ? '▾' : '▸'}</span>
                            {a.accountLabel}
                            <span className="ml-2 text-xs text-gray-400">{a.lineCount} row{a.lineCount === 1 ? '' : 's'}</span>
                          </td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{rupees(a.openingBalance)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{rupees(a.closingBalance)}</td>
                        </tr>
                        {open && (
                          <tr>
                            <td colSpan={3} className="p-0"><StatementRows id={a.id} /></td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <CategoryTotals title="Money in" tone="green" data={agg.byCategory.in} sum={agg.inSum} />
            <CategoryTotals title="Money out" tone="red" data={agg.byCategory.out} sum={agg.outSum} />
          </div>

          <div className={`rounded-lg p-3 flex items-center justify-between ${agg.match ? 'bg-emerald-50' : 'bg-amber-50'}`}>
            <span className="text-sm text-gray-700">
              MFlow {rupees(agg.mflowNet)} · Bank {rupees(agg.bankNet)} · Δ {rupees(agg.delta)}
            </span>
            <span className={`text-base font-semibold ${agg.match ? 'text-emerald-700' : 'text-amber-700'}`}>
              {agg.match ? '✓' : '⚠'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button onClick={handshake} disabled={handshakeBusy || agg.accounts.length === 0}
              className="border border-gray-300 text-gray-700 rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-40">
              {handshakeBusy ? 'Re-zeroing…' : 'Re-zero cash on hand'}
            </button>
            <span className="text-gray-300 hidden sm:inline">|</span>
            {(['summary', 'ledger'] as const).flatMap(kind =>
              (['csv', 'pdf'] as const).map(format => {
                const key = `${kind}-${format}`
                return (
                  <button key={key} onClick={() => download(kind, format)} disabled={downloadBusy === key}
                    className="text-xs font-medium text-gray-600 border border-gray-200 rounded-lg px-2.5 py-1.5 hover:bg-gray-50 disabled:opacity-40">
                    {downloadBusy === key ? '…' : `${kind === 'summary' ? 'Summary' : 'Ledger'} ${format.toUpperCase()}`}
                  </button>
                )
              }),
            )}
          </div>
          <p className="text-xs text-gray-500">
            Re-zero cash on hand sets MFlow's cash to the bank's month-end balance — do this once the month's statements are all committed (Δ badge green).
          </p>
        </>
      )}
    </div>
  )
}

// The committed transaction rows for one account, fetched on demand when its month-view row is
// expanded. Read-only + paginated (a busy month runs to hundreds of rows). This is the "see the data
// I uploaded" view — the rows live in the DB but weren't surfaced anywhere after commit.
const ROWS_PER_PAGE = 50
function StatementRows({ id }: { id: string }) {
  const [lines, setLines] = useState<CommittedLine[] | null>(null)
  const [err, setErr] = useState('')
  const [page, setPage] = useState(0)
  useEffect(() => {
    let live = true
    setLines(null); setErr(''); setPage(0)
    fetchStatement(id)
      .then(r => { if (live) setLines(r.statement.lines) })
      .catch(e => { if (live) setErr(apiErrorMessage(e)) })
    return () => { live = false }
  }, [id])

  if (err) return <p className="px-3 py-2 text-xs text-red-600">{err}</p>
  if (!lines) return <p className="px-3 py-2 text-xs text-gray-400">Loading rows…</p>
  if (!lines.length) return <p className="px-3 py-2 text-xs text-gray-400">No rows in this statement.</p>

  const pages = Math.ceil(lines.length / ROWS_PER_PAGE)
  const start = page * ROWS_PER_PAGE
  const slice = lines.slice(start, start + ROWS_PER_PAGE)
  return (
    <div className="bg-gray-50 border-t border-gray-200 px-2 py-2">
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-gray-400">
              <th className="text-left font-medium px-2 py-1">Date</th>
              <th className="text-left font-medium px-2 py-1">Counterparty / description</th>
              <th className="text-left font-medium px-2 py-1">Category</th>
              <th className="text-right font-medium px-2 py-1">Amount</th>
            </tr>
          </thead>
          <tbody>
            {slice.map((l, i) => (
              <tr key={start + i} className="border-t border-gray-200">
                <td className="px-2 py-1 whitespace-nowrap text-gray-500">{l.date ? l.date.slice(0, 10) : '—'}</td>
                <td className="px-2 py-1">
                  <span className="text-gray-800">{l.counterparty || l.description || '—'}</span>
                  {l.counterparty && l.description && <span className="ml-1 text-gray-400">· {l.description}</span>}
                </td>
                <td className="px-2 py-1 text-gray-600">
                  {l.categoryLabel || <span className="text-amber-600">untagged</span>}
                  {l.isTransfer && <span className="ml-1 text-gray-400">(transfer)</span>}
                </td>
                <td className={`px-2 py-1 text-right tabular-nums ${l.direction === 'in' ? 'text-green-700' : 'text-red-700'}`}>
                  {l.direction === 'in' ? '+' : '−'}{rupees(l.amount)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-between px-2 pt-2 text-xs text-gray-500">
          <span>{start + 1}–{Math.min(start + ROWS_PER_PAGE, lines.length)} of {lines.length}</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0}
              className="rounded border border-gray-200 px-2 py-0.5 disabled:opacity-40">‹ Prev</button>
            <button onClick={() => setPage(p => Math.min(pages - 1, p + 1))} disabled={page >= pages - 1}
              className="rounded border border-gray-200 px-2 py-0.5 disabled:opacity-40">Next ›</button>
          </div>
        </div>
      )}
    </div>
  )
}

function CategoryTotals({ title, tone, data, sum }: {
  title: string; tone: 'green' | 'red'; data: Record<string, { label: string; amount: number }>; sum: number
}) {
  const rows = Object.values(data).sort((a, b) => b.amount - a.amount)
  return (
    <div className="border border-gray-100 rounded-lg p-3">
      <div className="flex justify-between text-sm font-semibold mb-1.5">
        <span>{title}</span>
        <span className={`tabular-nums ${tone === 'green' ? 'text-green-700' : 'text-red-700'}`}>{rupees(sum)}</span>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-gray-400">No tagged lines.</p>
      ) : (
        <div className="space-y-1">
          {rows.map((r, i) => (
            <div key={i} className="flex justify-between text-xs text-gray-600">
              <span className="truncate">{r.label}</span>
              <span className="tabular-nums">{rupees(r.amount)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
