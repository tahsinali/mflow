import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useReadOnly } from '../auth/AuthContext'
import { Link } from 'react-router-dom'
import { skuName, skuWithCode } from '../lib/skuName'
import CopyList from '../lib/CopyList'
import { fetchPnl, downloadPnlXlsx, savePnlOverrides, setPnlUnlogged, type PnlReport, type PnlOverrides, type UnloggedExpense, fetchMissingGrn, dismissMissingGrn, type MissingGrnPo } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const less = (n: number) => n ? `−${rupees(n)}` : rupees(0)   // a deduction
const lakh = (n: number) => `₹${(Math.round(Number(n) || 0) / 100000).toFixed(2)}L`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const prevMonthOf = (m: string) => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}` }
// A close reason as picked at close; a bulk close carries a free-text note, shortened to say so.
const closeReasonLabel = (note: string) => /^bulk close/i.test(note) ? 'bulk-closed by age, no reason given' : note
const monthLabel = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleDateString('en-US', { month: 'short', year: '2-digit' }) }

type Mode = 'actuals' | 'whatif'
type Edits = Record<string, Record<string, number>>   // lineKey -> channelKey -> ₹  (PS = product sales incl. GST)
const PS = '__revenue__'
const BYP = 'by_product_sales'   // by-product row: read from the bank, editable only in what-if
// DTC (our storefront): a fixed column whose revenue (incl. GST), raw material and packaging are typed in each month.
const DTC = 'dtc'
const GST_RATE = 0.05   // for a channel with no sales to read a rate from (flour)
const DTC_TYPED = new Set([PS, 'raw_material', 'packing'])
// A saved What-if snapshot: the headline figures at save time + the edits/channels so it can be reloaded.
type Scenario = { id: string; name: string; rev: number; cm1: number; cm2: number; ebitda: number; edits: Edits; added: { key: string; name: string }[] }

// Product name to read, SKU code to search by; both selectable so either can be copied.
function SkuCell({ productLabel, clientSku, packSizeGrams }: { productLabel?: string; clientSku: string; packSizeGrams?: number }) {
  const named = !!productLabel && productLabel !== clientSku
  return named
    ? <>{skuName({ productLabel, clientSku, packSizeGrams })} <span className="font-mono text-xs opacity-70">({clientSku})</span></>
    : <span className="font-mono">{clientSku}</span>
}

export default function ProfitLossPage() {
  const ro = useReadOnly()
  // Opens on the month last picked (per browser); first visit / storage off → last month, the latest
  // complete one. The running month is a pick away.
  const saved = (k: string) => { try { const v = localStorage.getItem(k); return v && /^\d{4}-\d{2}$/.test(v) ? v : null } catch { return null } }
  const [month, setMonth] = useState(() => saved('mis.month') ?? prevMonthOf(thisMonth()))
  const [compare, setCompare] = useState(() => saved('mis.compare') ?? prevMonthOf(saved('mis.month') ?? prevMonthOf(thisMonth())))
  useEffect(() => { try { localStorage.setItem('mis.month', month); localStorage.setItem('mis.compare', compare) } catch { /* storage off — non-fatal */ } }, [month, compare])
  const [report, setReport] = useState<PnlReport | null>(null)
  const [loading, setLoading] = useState(false)   // true while a month / compare change is being fetched
  // Excel download: a run of months, opened from the toolbar. Defaults to the month on screen.
  const [xlsxOpen, setXlsxOpen] = useState(false)
  const [xlsxFrom, setXlsxFrom] = useState('')
  const [xlsxTo, setXlsxTo] = useState('')
  const [xlsxBusy, setXlsxBusy] = useState(false)
  const [xlsxErr, setXlsxErr] = useState('')
  const monthsBetween = (a: string, b: string) => { const [ya, ma] = a.split('-').map(Number), [yb, mb] = b.split('-').map(Number); return (yb - ya) * 12 + (mb - ma) + 1 }
  const xlsxCount = xlsxFrom && xlsxTo ? monthsBetween(xlsxFrom, xlsxTo) : 0
  const openXlsx = () => { setXlsxFrom(month); setXlsxTo(month); setXlsxErr(''); setXlsxOpen(o => !o) }
  const downloadXlsx = async () => {
    setXlsxBusy(true); setXlsxErr('')
    try { await downloadPnlXlsx(xlsxFrom, xlsxTo); setXlsxOpen(false) }
    catch { setXlsxErr('Could not build the file. Try fewer months.') }
    finally { setXlsxBusy(false) }
  }
  const [err, setErr] = useState('')
  const [mode, setMode] = useState<Mode>('actuals')
  const [edits, setEdits] = useState<Edits>({})
  const [addedChannels, setAddedChannels] = useState<{ key: string; name: string }[]>([])
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  // Edit buffer: while a cell input is focused, show the raw string the user is typing instead of the
  // formatted value (Math.round / toFixed). Reformatting a controlled input on every keystroke fights
  // the user's typing and jumps the caret to the end — this keeps typing smooth. One buffer suffices
  // since only one input can hold focus at a time. `focusKey` = `${lineKey}|${ch}|${kind}`.
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const [buffer, setBuffer] = useState('')
  const [scenarios, setScenarios] = useState<Scenario[]>([])
  const [unloggedBusy, setUnloggedBusy] = useState(false)
  // POs due this month with no GRN — loaded separately so the P&L never waits on it.
  const [missingGrn, setMissingGrn] = useState<MissingGrnPo[] | null>(null)
  const [showDismissed, setShowDismissed] = useState(false)
  // Dismiss / restore a PO on the no-GRN alarm — saved for everyone; shown at once, put back if the save fails.
  const setDismissed = async (p: MissingGrnPo, dismissed: boolean) => {
    const flip = (v: boolean) => setMissingGrn(xs => xs && xs.map(x => (x.poNumber === p.poNumber && x.clientGstin === p.clientGstin ? { ...x, dismissed: v } : x)))
    flip(dismissed)
    try { await dismissMissingGrn(p.poNumber, p.clientGstin, dismissed) } catch { flip(!dismissed) }
  }
  useEffect(() => {
    let live = true
    setMissingGrn(null)
    fetchMissingGrn(month).then(r => { if (live) setMissingGrn(r.pos) }).catch(() => { if (live) setMissingGrn(null) })
    return () => { live = false }
  }, [month])

  // Which request is current: a slow answer for a month the reader has already left must not land over the new one.
  const reqSeq = useRef(0)
  const load = useCallback(async () => {
    const seq = ++reqSeq.current
    setLoading(true)
    try {
      setErr('')
      const r = await fetchPnl(month, compare)
      if (seq !== reqSeq.current) return
      setReport(r)
      setEdits({}); setAddedChannels([])
    } catch (e: any) {
      if (seq !== reqSeq.current) return
      setErr(/403|forbidden/i.test(e.message) ? 'The P&L is visible to the plant manager only.' : 'Failed to load.')
    } finally {
      if (seq === reqSeq.current) setLoading(false)
    }
  }, [month, compare])
  useEffect(() => { load() }, [load])

  // Leaving what-if drops the hypothetical; entering it snapshots nothing (actuals live in `report`).
  const switchMode = (m: Mode) => {
    if (m === mode) return
    if (m === 'actuals') { setEdits({}); setAddedChannels([]) }
    setMode(m)
  }

  // Pull the month's unlogged bank spend into the cost lines (or take it back out), then reload so
  // every line, subtotal and channel column reflects it. Persisted per month — see MisOverride.
  const toggleUnlogged = async (applied: boolean) => {
    setUnloggedBusy(true)
    try { await setPnlUnlogged(month, applied); await load() }
    catch { setErr('Could not update the unlogged-expense adjustment.') }
    finally { setUnloggedBusy(false) }
  }

  // ── derived model ───────────────────────────────────────────────────────────
  // misLine key → its display label, for the Unlogged Expenses table (the report already carries
  // every line's label, so there is no second taxonomy to keep in sync).
  const lineLabel = useCallback(
    (key: string) => report?.lines.find(l => l.key === key)?.label ?? key,
    [report],
  )
  // Unlogged rows grouped by the P&L line they feed. Several categories can share one line
  // (Electricity + Generator/Diesel → Electricity, Genset & Fuel; six categories → Others), so a category row on
  // its own never reconciles against the line above — the group total is what moves the waterfall.
  const unloggedGroups = useMemo(() => {
    const by = new Map<string, UnloggedExpense[]>()
    for (const r of report?.unlogged?.rows ?? []) by.set(r.misLine, [...(by.get(r.misLine) ?? []), r])
    return [...by.entries()]
      .map(([misLine, rows]) => ({
        misLine, rows,
        bank: rows.reduce((t, r) => t + r.bankTotal, 0),
        logged: rows.reduce((t, r) => t + r.loggedTotal, 0),
        adjustment: rows.reduce((t, r) => t + r.adjustment, 0),
      }))
      .sort((a, b) => Math.abs(b.adjustment) - Math.abs(a.adjustment))
  }, [report])
  const channels = useMemo(() => report ? [...report.channels, ...addedChannels] : [], [report, addedChannels])
  const baseCell = useMemo(() => {
    const m: Record<string, Record<string, number>> = {}
    if (report) {
      for (const l of report.lines) if (l.kind === 'line') m[l.key] = l.cells
      m[PS] = report.revenue.productSales.cells
      m[BYP] = report.revenue.byProduct.cells
    }
    return m
  }, [report])
  // per-line comparison % (server pct − server bps/100), for live Δbps as cells are edited
  const comparePct = useMemo(() => {
    const m: Record<string, number> = {}
    if (report) for (const l of report.lines) m[l.key] = l.pct - l.bps / 100
    return m
  }, [report])

  const cellVal = useCallback((lineKey: string, ch: string): number => {
    const e = edits[lineKey]?.[ch]
    if (e !== undefined) return e
    return baseCell[lineKey]?.[ch] ?? 0
  }, [edits, baseCell])

  // GST inside a channel's product sales. An edited figure keeps the channel's own GST share.
  const gstCh = (ch: string): number => {
    const sales = cellVal(PS, ch), gst = report?.revenue.gst.cells[ch] ?? 0
    if (edits[PS]?.[ch] === undefined) return gst
    const was = report?.revenue.productSales.cells[ch] ?? 0
    return Math.round(sales * (was > 0 ? gst / was : GST_RATE / (1 + GST_RATE)))
  }
  const revCh = (ch: string) => cellVal(PS, ch) - gstCh(ch) + cellVal(BYP, ch)
  const lineDefs = useMemo(() => report ? report.lines.filter(l => l.kind === 'line') : [], [report])
  const combinedRev = () => channels.reduce((s, c) => s + revCh(c.key), 0)
  const combinedLine = (k: string) => channels.reduce((s, c) => s + cellVal(k, c.key), 0)
  const tierSumCh = (tier: string, ch: string) => lineDefs.filter(l => l.tier === tier).reduce((s, l) => s + cellVal(l.key, ch), 0)
  const subCh = (key: string, ch: string) => {
    const cm1 = revCh(ch) - tierSumCh('cm1', ch)
    if (key === 'cm1') return cm1
    const cm2 = cm1 - tierSumCh('cm2', ch)
    if (key === 'cm2') return cm2
    return cm2 - tierSumCh('overhead', ch)
  }
  const subCombined = (key: string) => channels.reduce((s, c) => s + subCh(key, c.key), 0)

  const bpsFor = (pct: number, key: string) => {
    const cp = comparePct[key]
    if (cp === undefined || report?.compareMonth == null) return null
    return Math.round((pct - cp) * 100)
  }

  const dirty = Object.keys(edits).length > 0
  const canEdit = (manual: boolean) => !ro && (mode === 'whatif' || manual)
  const canEditCell = (lineKey: string, ch: string, manual: boolean) => canEdit(manual) || (!ro && ch === DTC && DTC_TYPED.has(lineKey))

  // what-if scenario: current EBITDA vs the actuals baseline (report, before edits)
  const scenario = useMemo(() => {
    if (!report) return null
    const actualEbitdaPct = report.lines.find(l => l.key === 'ebitda')?.pct ?? 0
    const rev = combinedRev()
    const eb = subCombined('ebitda')
    const pct = rev > 0 ? eb / rev * 100 : 0
    return { eb, pct, deltaBps: Math.round((pct - actualEbitdaPct) * 100) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, edits, addedChannels])

  // ── edit handlers ─────────────────────────────────────────────────────────────
  const setCell = (lineKey: string, ch: string, raw: string) => {
    const n = raw.replace(/[^0-9]/g, '')
    setEdits(prev => ({ ...prev, [lineKey]: { ...(prev[lineKey] ?? {}), [ch]: n === '' ? 0 : parseInt(n, 10) } }))
  }
  // What-if: edit a cell as a % of that channel's revenue → back-solve ₹ = pct × channelRevenue.
  const setPct = (lineKey: string, ch: string, raw: string) => {
    const p = parseFloat(raw.replace(/[^0-9.]/g, '')) || 0
    const chRev = revCh(ch)
    setEdits(prev => ({ ...prev, [lineKey]: { ...(prev[lineKey] ?? {}), [ch]: Math.round(p / 100 * chRev) } }))
  }
  const addChannel = () => {
    const name = window.prompt('New channel name', `New client ${addedChannels.length + 1}`)
    if (name === null) return
    setAddedChannels(prev => [...prev, { key: `__new_${prev.length + 1}`, name: name.trim() || `New client ${prev.length + 1}` }])
    if (mode !== 'whatif') setMode('whatif')
  }
  const removeChannel = (key: string) =>
    setAddedChannels(prev => prev.filter(c => c.key !== key))

  // ── what-if scenario snapshots (compare) ──────────────────────────────────────
  const saveScenario = () => setScenarios(prev => [...prev, {
    id: `sc_${Date.now()}`, name: `Scenario ${prev.length + 1}`,
    rev: combinedRev(), cm1: subCombined('cm1'), cm2: subCombined('cm2'), ebitda: subCombined('ebitda'),
    edits: JSON.parse(JSON.stringify(edits)), added: addedChannels.map(c => ({ ...c })),
  }])
  const restoreScenario = (s: Scenario) => { setMode('whatif'); setAddedChannels(s.added.map(c => ({ ...c }))); setEdits(JSON.parse(JSON.stringify(s.edits))) }
  const removeScenario = (id: string) => setScenarios(prev => prev.filter(s => s.id !== id))
  const renameScenario = (id: string, name: string) => setScenarios(prev => prev.map(s => s.id === id ? { ...s, name } : s))

  const save = async () => {
    if (!report) return
    setSaving(true)
    try {
      // union of already-saved overrides + current edits, limited to REAL channels (added ones are
      // what-if only) and real line keys (drop the sales row — sales aren't an override).
      const realChannels = new Set(report.channels.map(c => c.key))
      const merged: PnlOverrides = JSON.parse(JSON.stringify(report.savedOverrides || {}))
      for (const [lineKey, byCh] of Object.entries(edits)) {
        // Product sales aren't an override — except DTC's, which are typed in GST-inclusive (as banked).
        if (lineKey === PS && !byCh[DTC]) continue
        for (const [ch, v] of Object.entries(byCh)) {
          if (!realChannels.has(ch)) continue
          if (lineKey === PS && ch !== DTC) continue
          ;(merged[lineKey] ??= {})[ch] = v
        }
      }
      await savePnlOverrides(month, merged)
      setSavedFlash(true); setTimeout(() => setSavedFlash(false), 1400)
      await load()
    } catch { setErr('Could not save figures.') }
    finally { setSaving(false) }
  }

  // ── render ────────────────────────────────────────────────────────────────────
  const tierLabel: Record<string, string> = { cm1: 'CM1 · Variable Production', cm2: 'CM2 · Channel Costs', overhead: 'Overhead · Fixed Operating' }
  const rev = combinedRev()

  // Plain render helpers — NOT nested components. Defining a component inside the render body gives it
  // a new identity every render, which remounts its subtree; for an <input> that means focus is lost
  // after each keystroke. Returning JSX from a function keeps the same element type, so inputs persist.
  const bpsEl = (pct: number, k: string, goodUp: boolean) => {
    const d = bpsFor(pct, k)
    if (d === null) return <span className="text-ink-faint">—</span>
    if (d === 0) return <span className="text-ink-faint">±0 bps</span>
    const favorable = goodUp ? d > 0 : d < 0
    return <span className={favorable ? 'text-good' : 'text-bad'}>{d > 0 ? '▲ +' : '▼ '}{d} bps</span>
  }

  const moneyCell = (lineKey: string, ch: string, editable: boolean) => {
    const v = cellVal(lineKey, ch)
    const chRev = revCh(ch)
    const pctVal = chRev > 0 ? (v / chRev) * 100 : 0
    const showPct = lineKey !== PS && lineKey !== BYP     // income rows build up to revenue; % starts below it
    const pctEditable = mode === 'whatif' && editable     // % is editable only in what-if
    const isEdited = edits[lineKey]?.[ch] !== undefined
    const moneyKey = `${lineKey}|${ch}|money`, pctKey = `${lineKey}|${ch}|pct`
    // While focused, echo the raw buffer; otherwise show the formatted figure.
    const moneyShown = focusKey === moneyKey ? buffer : String(Math.round(v))
    const pctShown = focusKey === pctKey ? buffer : pctVal.toFixed(1)
    return (
      <td key={ch} className="text-right p-1 align-top">
        {editable
          ? <input value={moneyShown} inputMode="numeric"
              onFocus={() => { setFocusKey(moneyKey); setBuffer(String(Math.round(v))) }}
              onBlur={() => setFocusKey(k => k === moneyKey ? null : k)}
              onChange={e => { const raw = e.target.value.replace(/[^0-9]/g, ''); setBuffer(raw); setCell(lineKey, ch, raw) }}
              className={`w-24 text-right tabular-nums rounded border px-1.5 py-1 text-sm ${isEdited ? 'border-warn bg-warn-soft' : 'border-warn bg-warn-soft/60'} focus:outline focus:outline-2 focus:outline-emerald-600 focus:bg-surface`} />
          : <div className="p-1 tabular-nums">{rupees(v)}</div>}
        {showPct && (pctEditable
          ? <input value={pctShown} inputMode="decimal"
              onFocus={() => { setFocusKey(pctKey); setBuffer(pctVal.toFixed(1)) }}
              onBlur={() => setFocusKey(k => k === pctKey ? null : k)}
              onChange={e => { const raw = e.target.value.replace(/[^0-9.]/g, ''); setBuffer(raw); setPct(lineKey, ch, raw) }}
              className="mt-0.5 w-24 text-right tabular-nums rounded border border-accent bg-accent-soft/60 px-1.5 py-0.5 text-[11px] focus:outline focus:outline-2 focus:outline-sky-600 focus:bg-surface" />
          : <div className="mt-0.5 text-[10px] text-ink-faint tabular-nums">{pctVal.toFixed(1)}%</div>)}
      </td>
    )
  }

  return (
    <div className="p-4">
      <div className="flex flex-wrap items-center gap-3 mb-1">
        <h1 className="text-xl font-semibold">MIS</h1>
        {loading && (
          <span role="status" className="inline-flex items-center gap-1.5 text-sm font-medium text-warn bg-warn-soft border border-warn rounded px-2 py-0.5">
            <span className="inline-block h-3.5 w-3.5 rounded-full border-2 border-warn border-t-transparent animate-spin" aria-hidden />
            Loading {monthLabel(month)}…
          </span>
        )}
        <label className="text-sm text-ink-soft flex items-center gap-1">Month
          <input type="month" value={month} onChange={e => { setMonth(e.target.value); setCompare(prevMonthOf(e.target.value)) }} className="border rounded px-2 py-1" /></label>
        <label className="text-sm text-ink-soft flex items-center gap-1">Compare
          <input type="month" value={compare} onChange={e => setCompare(e.target.value)} className="border rounded px-2 py-1" /></label>
        {!ro && <div className="inline-flex bg-surface-alt rounded-lg p-0.5">
          {(['actuals', 'whatif'] as Mode[]).map(m => (
            <button key={m} onClick={() => switchMode(m)}
              className={`text-sm font-medium px-3 py-1 rounded-md ${mode === m ? 'bg-good text-white' : 'text-ink-soft'}`}>
              {m === 'actuals' ? 'Actuals' : 'What-if analysis'}
            </button>
          ))}
        </div>}
        <div className="ml-auto flex items-center gap-2">
          <div className="relative">
            <button onClick={openXlsx} className="text-sm border rounded px-3 py-1">Download Excel</button>
            {xlsxOpen && (
              <div className="absolute right-0 z-20 mt-1 w-72 rounded-lg border bg-surface p-3 shadow-lg text-sm">
                <div className="font-medium mb-2">MIS as Excel</div>
                <label className="flex items-center justify-between gap-2 mb-2 text-ink-soft">From
                  <input type="month" value={xlsxFrom} max={xlsxTo || undefined} onChange={e => setXlsxFrom(e.target.value)} className="border rounded px-2 py-1" /></label>
                <label className="flex items-center justify-between gap-2 mb-2 text-ink-soft">To
                  <input type="month" value={xlsxTo} min={xlsxFrom || undefined} onChange={e => setXlsxTo(e.target.value)} className="border rounded px-2 py-1" /></label>
                <p className="text-xs text-ink-soft mb-2">
                  A summary of all channels by month, then a sheet per month with every channel. Same rows as on screen.
                  {xlsxCount > 12 && <b className="block text-bad mt-1">12 months at most.</b>}
                </p>
                {xlsxErr && <p className="text-xs text-bad mb-2">{xlsxErr}</p>}
                <div className="flex justify-end gap-2">
                  <button onClick={() => setXlsxOpen(false)} className="border rounded px-3 py-1">Cancel</button>
                  <button onClick={downloadXlsx} disabled={xlsxBusy || xlsxCount < 1 || xlsxCount > 12} className="bg-good text-white rounded px-3 py-1 disabled:opacity-40">
                    {xlsxBusy ? `Building ${xlsxCount} month${xlsxCount === 1 ? '' : 's'}…` : 'Download'}
                  </button>
                </div>
              </div>
            )}
          </div>
          {!ro && <button onClick={addChannel} className="text-sm border border-dashed border-good text-good rounded px-3 py-1">+ Add channel</button>}
          {ro ? null : mode === 'actuals' ? (
            <>
              <button onClick={() => { setEdits({}); setAddedChannels([]) }} disabled={!dirty} className="text-sm border rounded px-3 py-1 disabled:opacity-40">Revert</button>
              <button onClick={save} disabled={!dirty || saving} className="text-sm bg-good text-white rounded px-3 py-1 disabled:opacity-40">{savedFlash ? 'Saved ✓' : 'Save figures'}</button>
            </>
          ) : (
            <>
              <button onClick={saveScenario} className="text-sm border border-good text-good rounded px-3 py-1">📌 Save scenario</button>
              <button onClick={() => { setEdits({}); setAddedChannels([]) }} disabled={!dirty && !addedChannels.length} className="text-sm border rounded px-3 py-1 disabled:opacity-40">Discard scenario</button>
            </>
          )}
        </div>
      </div>
      <p className="text-sm text-ink-soft mb-3">Per-channel columns sum into Combined. Each Combined line as ₹, % of revenue, and Δ vs {report?.compareMonth ? monthLabel(report.compareMonth) : 'the comparison month'} in basis points.</p>

      {err && <div className="text-warn bg-warn-soft border border-warn rounded p-3 mb-3">{err}</div>}

      {mode === 'whatif' && scenario && (
        <div className="flex flex-wrap items-center gap-4 mb-3 rounded-lg border border-good bg-good-soft px-4 py-3">
          <span className="text-xs font-bold tracking-wider uppercase text-good">◆ What-if analysis</span>
          <span className="text-sm text-ink-soft">Scenario EBITDA <b className="text-lg text-ink tabular-nums">{lakh(scenario.eb)}</b> · {scenario.pct.toFixed(1)}% of revenue</span>
          <span className={`text-sm font-bold tabular-nums ${scenario.deltaBps > 0 ? 'text-good' : scenario.deltaBps < 0 ? 'text-bad' : 'text-ink-faint'}`}>
            {scenario.deltaBps > 0 ? '▲ +' : scenario.deltaBps < 0 ? '▼ ' : '±'}{scenario.deltaBps} bps vs actual
          </span>
        </div>
      )}

      {scenarios.length > 0 && report && (() => {
        const base = {
          rev: report.revenue.combined,
          cm1: report.lines.find(l => l.key === 'cm1')?.combined ?? 0,
          cm2: report.lines.find(l => l.key === 'cm2')?.combined ?? 0,
          ebitda: report.lines.find(l => l.key === 'ebitda')?.combined ?? 0,
        }
        const cols = [
          { id: 'actual', name: 'Actual', ...base, scenario: null as Scenario | null },
          ...scenarios.map(s => ({ id: s.id, name: s.name, rev: s.rev, cm1: s.cm1, cm2: s.cm2, ebitda: s.ebitda, scenario: s as Scenario | null })),
        ]
        const pctOf = (v: number, r: number) => (r > 0 ? (v / r) * 100 : 0)
        const metrics = [{ key: 'cm1' as const, label: 'CM1' }, { key: 'cm2' as const, label: 'CM2' }, { key: 'ebitda' as const, label: 'EBITDA' }]
        const basePct = { cm1: pctOf(base.cm1, base.rev), cm2: pctOf(base.cm2, base.rev), ebitda: pctOf(base.ebitda, base.rev) }
        return (
          <div className="mb-4 rounded-lg border border-line overflow-x-auto">
            <div className="px-3 py-2 bg-surface-alt flex flex-wrap items-baseline gap-x-2">
              <span className="text-[11px] font-bold uppercase tracking-wide text-ink-soft">◆ Scenario comparison — saved What-if snapshots vs Actual</span>
              <span className="text-[11px] text-warn">⚠ Temporary — these snapshots clear when you reload the page.</span>
            </div>
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-ink-soft text-[11px] uppercase align-bottom">
                  <th className="text-left p-2">Metric</th>
                  {cols.map(c => (
                    <th key={c.id} className="text-right p-2">
                      {!c.scenario
                        ? <span className="font-semibold text-ink-soft">Actual</span>
                        : <div className="flex flex-col items-end gap-1">
                            <input value={c.name} onChange={e => renameScenario(c.id, e.target.value)} className="w-28 text-right border rounded px-1 py-0.5 text-xs normal-case" />
                            <div className="flex gap-1">
                              <button onClick={() => restoreScenario(c.scenario!)} className="text-[10px] text-good border border-good rounded px-1.5 py-0.5 normal-case">Restore</button>
                              <button onClick={() => removeScenario(c.id)} className="text-[10px] text-ink-faint hover:text-bad border rounded px-1.5 py-0.5">✕</button>
                            </div>
                          </div>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="border-t">
                  <td className="p-2 text-ink-soft">Revenue</td>
                  {cols.map(c => <td key={c.id} className="text-right p-2 tabular-nums">{rupees(c.rev)}</td>)}
                </tr>
                {metrics.map(m => (
                  <tr key={m.key} className="border-t">
                    <td className="p-2 text-ink-soft">{m.label}</td>
                    {cols.map(c => {
                      const val = c[m.key]
                      const pct = pctOf(val, c.rev)
                      const dBps = Math.round((pct - basePct[m.key]) * 100)
                      return (
                        <td key={c.id} className="text-right p-2 tabular-nums">
                          <div className={m.key === 'ebitda' ? 'font-semibold text-ink' : 'text-ink'}>{rupees(val)}</div>
                          <div className="text-[11px] text-ink-soft">{pct.toFixed(1)}%{c.scenario && dBps !== 0 && <span className={dBps > 0 ? 'text-good' : 'text-bad'}> {dBps > 0 ? '+' : ''}{dBps}bps</span>}</div>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      })()}

      {report?.staffPay && (report.staffPay.statementsFound === 0 ? (
        <div className="mb-3 rounded border border-warn bg-warn-soft p-2.5 text-xs text-warn">
          <b>No staff cost in {monthLabel(month)} yet.</b> Wages and salaries come from the bank statement, and none has been committed for this month.
        </div>
      ) : (
        <div className="mb-3 rounded border border-line bg-surface-alt p-2.5 text-xs text-ink-soft">
          Contract Wages and Salary (incl. directors) are what the bank paid in {monthLabel(month)} under the Wages, Salary and Overtime tags. Salaries are usually paid the month after the work. Payroll is not used. Tag money paid back to staff for expenses as Reimbursement, not Wages.
          {report.staffPay.rows.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer font-semibold text-accent">Who was paid ({report.staffPay.rows.length})</summary>
              <div className="overflow-x-auto mt-1">
                <table className="text-xs">
                  <tbody>
                    {report.staffPay.rows.map(r => (
                      <tr key={r.payee}>
                        <td className="py-0.5 pr-4">{r.payee}</td>
                        <td className="py-0.5 pr-4">{r.line === 'contract' ? 'Contract Wages' : 'Salary (incl. directors)'}</td>
                        <td className="py-0.5 pr-4 text-right tabular-nums">{rupees(r.amount)}</td>
                        <td className="py-0.5 text-right tabular-nums">{r.payments} payment{r.payments === 1 ? '' : 's'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </div>
      ))}

      {report?.reimbursements && report.reimbursements.total > 0 && (
        <div className="mb-3 rounded border border-line bg-surface-alt p-2.5 text-xs text-ink-soft">
          Reimbursements are {rupees(report.reimbursements.total)} this month, from bank payments tagged Reimbursement. Each goes to the expense lines on the person's claim; any raw or packing material on a claim is left out because it is already costed.
          {report.reimbursements.noClaim.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer font-semibold text-accent">Paid without a matching claim, counted under Others ({report.reimbursements.noClaim.length})</summary>
              {report.reimbursements.noClaim.map((r, i) => <div key={i} className="py-0.5 tabular-nums">{r.date} · {r.payee} · {rupees(r.amount)}</div>)}
            </details>
          )}
        </div>
      )}

      {report?.costGapFlags && report.costGapFlags.length > 0 && (
        <div className="text-warn bg-warn-soft border border-warn rounded p-3 mb-3">
          <p className="font-semibold">
            ⚠ Some dispatch lines are excluded from this P&amp;L — missing price or cost data, or an SKU not confirmed yet (see the reason on each line). <CopyList items={[...new Set(report.costGapFlags.map(f => skuWithCode({ productLabel: f.productLabel, clientSku: f.sku, packSizeGrams: f.packSizeGrams })))]} label="Copy products" what="products" />
          </p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-warn">
                  <th className="p-1 pr-4">Client</th>
                  <th className="p-1 pr-4">Product</th>
                  <th className="p-1 pr-4 text-right">Units</th>
                  <th className="p-1 pr-4 text-right">Sales (excl. GST)</th>
                  <th className="p-1">Reason</th>
                </tr>
              </thead>
              <tbody>
                {report.costGapFlags.map((f, i) => (
                  <tr key={`${f.channel}-${f.sku}-${i}`}>
                    <td className="p-1 pr-4">{f.clientName}</td>
                    <td className="p-1 pr-4 select-text"><SkuCell productLabel={f.productLabel} clientSku={f.sku} packSizeGrams={f.packSizeGrams} /></td>
                    <td className="p-1 pr-4 text-right tabular-nums">{f.units}</td>
                    <td className="p-1 pr-4 text-right tabular-nums">{rupees(f.netRevenue)}</td>
                    <td className="p-1">{f.reason === 'unpriced' ? 'Missing price' : f.reason === 'zero_raw_cost' ? 'Zero material cost (unpriced)'
                      : f.reason === 'unconfirmed_mapping' ? <>SKU not confirmed — <Link to="/finished-goods/config" className="underline">confirm in Finished Goods → Config</Link></> : 'Missing cost'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {report?.costWarnings && report.costWarnings.length > 0 && (
        <div className="text-accent bg-accent-soft border border-accent rounded p-3 mb-3">
          <p className="font-semibold">
            ⓘ Some lines are counted, but their packing cost is ₹0 — set the SKU's packing BOM / price its packing materials so COGS is complete.
           <CopyList items={[...new Set(report.costWarnings.map(f => skuWithCode({ productLabel: f.productLabel, clientSku: f.sku, packSizeGrams: f.packSizeGrams })))]} label="Copy products" what="products" /></p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-accent">
                  <th className="p-1 pr-4">Client</th>
                  <th className="p-1 pr-4">Product</th>
                  <th className="p-1 pr-4 text-right">Units</th>
                  <th className="p-1">Reason</th>
                </tr>
              </thead>
              <tbody>
                {report.costWarnings.map((f, i) => (
                  <tr key={`${f.channel}-${f.sku}-${i}`}>
                    <td className="p-1 pr-4">{f.clientName}</td>
                    <td className="p-1 pr-4 select-text"><SkuCell productLabel={f.productLabel} clientSku={f.sku} packSizeGrams={f.packSizeGrams} /></td>
                    <td className="p-1 pr-4 text-right tabular-nums">{f.units}</td>
                    <td className="p-1">Zero packing cost</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <p className="mb-3 text-xs text-ink-soft">
        Revenue is booked from GRNs: the units the client accepted × the price we invoiced, in the month the goods were dispatched.
        A dispatch with no GRN yet counts nowhere (neither revenue nor its cost) until the GRN arrives. Product Sales are shown with GST, which is then taken off. By-Product Sales are the month's bank receipts tagged Choker Sale, shared across channels by sales. Revenue is what is left, and every margin and % runs from it.
        {' '}Each price is checked against the rate printed on the client's GRN.
        {' '}DTC is typed in: its product sales (as they reach the bank, incl. GST), raw materials and packaging; it carries its revenue share of every other cost.
        {report?.awaitingGrn && report.awaitingGrn.lines > 0 && <> <b className="text-warn">{rupees(report.awaitingGrn.value)} of this month's dispatches ({report.awaitingGrn.lines} line{report.awaitingGrn.lines === 1 ? '' : 's'}) is waiting for a GRN.</b></>}
      </p>

      {report?.priceChecks && report.priceChecks.length > 0 && (
        <div className="text-warn bg-warn-soft border border-warn rounded p-3 mb-3">
          <p className="font-semibold">
            ⚠ {report.priceChecks.length} line{report.priceChecks.length === 1 ? '' : 's'}: the client's GRN shows a different price from the one we invoiced.
           <CopyList items={[...new Set(report.priceChecks.map(f => skuWithCode(f)))]} label="Copy products" what="products" /></p>
          <p className="text-xs mt-0.5">Revenue above uses our invoiced price. Check the GRN and fix whichever side is wrong (the PO price, or the invoice).</p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-warn">
                  <th className="p-1 pr-4">Client</th>
                  <th className="p-1 pr-4">PO</th>
                  <th className="p-1 pr-4">Product</th>
                  <th className="p-1 pr-4 text-right">Units</th>
                  <th className="p-1 pr-4 text-right">We invoiced</th>
                  <th className="p-1 pr-4 text-right">GRN shows</th>
                  <th className="p-1">GRN</th>
                </tr>
              </thead>
              <tbody>
                {report.priceChecks.map(f => (
                  <tr key={`${f.clientGstin}-${f.poNumber}-${f.clientSku}-${f.invoicePrice}`}>
                    <td className="p-1 pr-4">{f.clientName}</td>
                    <td className="p-1 pr-4 tabular-nums">{f.poNumber}</td>
                    <td className="p-1 pr-4 select-text"><SkuCell productLabel={f.productLabel} clientSku={f.clientSku} packSizeGrams={f.packSizeGrams} /></td>
                    <td className="p-1 pr-4 text-right tabular-nums">{f.units}</td>
                    <td className="p-1 pr-4 text-right tabular-nums">₹{f.invoicePrice.toFixed(2)}</td>
                    <td className="p-1 pr-4 text-right tabular-nums">{f.grnRates.map(r => `₹${r.toFixed(2)}`).join(', ')}{!f.grnShowsGst && <span title="This GRN prints no GST %, so its rate may include GST — it was also compared against our price plus GST"> *</span>}</td>
                    <td className="p-1">{f.grnNumbers.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {report.priceChecks.some(f => !f.grnShowsGst) && <p className="mt-1 text-[11px]">* this GRN prints no GST %; its rate was also checked as GST-inclusive and still doesn't match.</p>}
        </div>
      )}

      {missingGrn && missingGrn.length > 0 && (() => {
        const all = missingGrn
        const gone = all.filter(p => p.dismissed)
        const missingGrn_ = all.filter(p => !p.dismissed)
        if (!missingGrn_.length) return (
          <p className="mb-3 text-xs text-ink-soft">No-GRN alarm: all {gone.length} PO{gone.length === 1 ? '' : 's'} for {monthLabel(month)} dismissed.{' '}
            <button type="button" className="underline" onClick={() => setShowDismissed(v => !v)}>{showDismissed ? 'Hide' : 'Show'} them</button>
            {showDismissed && <span className="block mt-1">{gone.map(p => (
              <span key={`${p.clientGstin}-${p.poNumber}`} className="mr-3 inline-flex items-center gap-1 tabular-nums">{p.poNumber}
                <button type="button" className="font-semibold text-accent-ink underline" onClick={() => void setDismissed(p, false)}>Restore</button></span>
            ))}</span>}
          </p>
        )
        const shipped = missingGrn_.filter(p => p.dispatches > 0)
        const atRisk = shipped.reduce((s, p) => s + p.dispatchedValue, 0)
        // Never-dispatched POs counted by why they closed (client cancelled, expired, …), so the headline reads right.
        const byReason = [...missingGrn_.filter(p => p.dispatches === 0).reduce((m, p) => {
          const r = p.closeNote ? closeReasonLabel(p.closeNote) : p.runStatus === 'expired' ? 'expired' : p.runStatus === 'completed' ? 'closed, no reason given' : 'still open'
          return m.set(r, (m.get(r) ?? 0) + 1)
        }, new Map<string, number>())].sort((a, b) => b[1] - a[1])
        const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' })
        return (
          <div className="text-warn bg-warn-soft border border-warn rounded p-3 mb-3">
            <p className="font-semibold">
              ⚠ {missingGrn_.length} PO{missingGrn_.length === 1 ? '' : 's'} due to dispatch in {monthLabel(month)} have no GRN yet
              {shipped.length > 0
                ? <> — {shipped.length} already dispatched ({rupees(atRisk)} not in revenue until the GRN arrives)</>
                : <> — none of them dispatched</>}.
            </p>
            {byReason.length > 0 && <p className="text-xs mt-0.5">{byReason.map(([r, n]) => `${n} ${r}`).join(' · ')}</p>}
            <div className="overflow-x-auto mt-2">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="text-left text-warn">
                    <th className="p-1 pr-4">Client</th>
                    <th className="p-1 pr-4">PO</th>
                    <th className="p-1 pr-4">Dispatch target</th>
                    <th className="p-1 pr-4">Status</th>
                    <th className="p-1 pr-4 text-right">Dispatched value</th>
                    <th className="p-1" />
                  </tr>
                </thead>
                <tbody>
                  {missingGrn_.map(p => (
                    <tr key={`${p.clientGstin}-${p.poNumber}`}>
                      <td className="p-1 pr-4">{p.clientName}</td>
                      <td className="p-1 pr-4 tabular-nums">{p.poNumber}</td>
                      <td className="p-1 pr-4 tabular-nums">{fmtDay(p.dispatchTargetDate)}</td>
                      <td className="p-1 pr-4">{p.dispatches > 0
                        ? <b>Dispatched{p.lastDispatchedAt ? ` ${fmtDay(p.lastDispatchedAt)}` : ''} — GRN awaited</b>
                        : p.closeNote ? <span title={p.closeNote}>Closed{p.closedAt ? ` ${fmtDay(p.closedAt)}` : ''}, never dispatched — {closeReasonLabel(p.closeNote)}</span>
                        : p.runStatus === 'completed' ? 'Closed, never dispatched — no reason given'
                        : p.runStatus === 'expired' ? 'Expired, never dispatched'
                        : 'Open, not dispatched yet'}</td>
                      <td className="p-1 pr-4 text-right tabular-nums">{p.dispatches > 0 ? <>{rupees(p.dispatchedValue)}{p.sharedChallan && <span title="A challan also carried other POs — this includes their lines"> *</span>}</> : '—'}</td>
                      <td className="p-1 text-right"><button type="button" className="text-xs font-semibold underline opacity-70 hover:opacity-100"
                        title="Resolved — take it off this alarm for everyone (it comes back if the PO is dispatched)" onClick={() => void setDismissed(p, true)}>Dismiss</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {missingGrn_.some(p => p.sharedChallan) && <p className="mt-1 text-[11px]">* includes other POs shipped on the same challan.</p>}
            {gone.length > 0 && (
              <p className="mt-1 text-xs">{gone.length} dismissed.{' '}
                <button type="button" className="underline" onClick={() => setShowDismissed(v => !v)}>{showDismissed ? 'Hide' : 'Show'}</button>
                {showDismissed && <span className="block mt-1">{gone.map(p => (
                  <span key={`${p.clientGstin}-${p.poNumber}`} className="mr-3 inline-flex items-center gap-1 tabular-nums">{p.poNumber}
                    <button type="button" className="font-semibold underline" onClick={() => void setDismissed(p, false)}>Restore</button></span>
                ))}</span>}
              </p>
            )}
          </div>
        )
      })()}

      {report?.unmappedExpenses && report.unmappedExpenses.length > 0 && (
        <div className="text-bad bg-bad-soft border border-bad rounded p-3 mb-3">
          <p className="font-semibold">
            ⚠ Some logged expenses/reimbursements are <b>dropped from this P&amp;L</b> — they reach no MIS line. Map the category to a P&amp;L line (System Admin → Expenses &amp; Reimbursement Categories), or re-tag the entry to a live category.
          </p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-bad">
                  <th className="p-1 pr-4">Category</th>
                  <th className="p-1 pr-4">Problem</th>
                  <th className="p-1 pr-4 text-right">Lines</th>
                  <th className="p-1 pr-4 text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {report.unmappedExpenses.map((u, i) => (
                  <tr key={`${u.categoryKey}-${i}`}>
                    <td className="p-1 pr-4">{u.categoryLabel} <span className="text-bad">({u.categoryKey})</span></td>
                    <td className="p-1 pr-4">{u.reason === 'unknown_category' ? 'Category no longer exists' : 'No MIS line chosen'}</td>
                    <td className="p-1 pr-4 text-right tabular-nums">{u.count}</td>
                    <td className="p-1 pr-4 text-right tabular-nums">{rupees(u.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {report && (
        <div className={`overflow-x-auto border rounded-lg transition-opacity ${loading ? 'opacity-40 pointer-events-none' : ''}`} aria-busy={loading}>
          <table className="min-w-full text-sm border-collapse">
            <thead>
              <tr className="text-ink-faint text-[11px] uppercase tracking-wide">
                <th className="text-left p-2 sticky left-0 bg-surface">Line</th>
                {channels.map(c => (
                  <th key={c.key} className="text-right p-2 whitespace-nowrap">
                    {c.name}{c.key.startsWith('__new_') && <button onClick={() => removeChannel(c.key)} className="ml-1 text-ink-faint hover:text-bad">✕</button>}
                  </th>
                ))}
                <th className="text-right p-2 text-good border-l">Combined</th>
                <th className="text-right p-2">% rev</th>
                <th className="text-right p-2">Δ vs {report.compareMonth ? monthLabel(report.compareMonth) : '—'}</th>
              </tr>
            </thead>
            <tbody>
              {/* Income → Revenue. The waterfall and every % run from Revenue. */}
              {([
                { key: PS, label: 'Product Sales (incl. GST)', cell: (ch: string) => moneyCell(PS, ch, canEditCell(PS, ch, false)), total: combinedLine(PS) },
                { key: 'gst', label: 'Less: GST', cell: (ch: string) => <td key={ch} className="text-right p-2 tabular-nums align-top">{less(gstCh(ch))}</td>, total: -channels.reduce((s, c) => s + gstCh(c.key), 0) },
                { key: BYP, label: 'By-Product Sales', cell: (ch: string) => moneyCell(BYP, ch, canEditCell(BYP, ch, false)), total: combinedLine(BYP) },
              ]).map(r => (
                <tr key={r.key}>
                  <td className="p-2 sticky left-0 bg-surface whitespace-nowrap">{r.label}</td>
                  {channels.map(c => r.cell(c.key))}
                  <td className="text-right p-2 border-l tabular-nums font-medium bg-good-soft/40">{r.total < 0 ? less(-r.total) : rupees(r.total)}</td>
                  <td /><td />
                </tr>
              ))}
              <tr className="bg-surface-alt font-semibold">
                <td className="p-2 sticky left-0 bg-surface-alt">Revenue</td>
                {channels.map(c => <td key={c.key} className="text-right p-2 tabular-nums">{rupees(revCh(c.key))}</td>)}
                <td className="text-right p-2 border-l tabular-nums">{rupees(rev)}</td>
                <td className="text-right p-2 text-ink-soft tabular-nums">100.0%</td>
                <td className="text-right p-2 text-ink-faint">—</td>
              </tr>

              {(['cm1', 'cm2', 'overhead'] as const).map(tier => {
                const defs = lineDefs.filter(l => l.tier === tier)
                const subKey = tier === 'cm1' ? 'cm1' : tier === 'cm2' ? 'cm2' : 'ebitda'
                const subLabel = tier === 'cm1' ? 'CM1' : tier === 'cm2' ? 'CM2' : 'EBITDA'
                const subComb = subCombined(subKey)
                const subPct = rev > 0 ? subComb / rev * 100 : 0
                return (
                  <Fragment key={tier}>
                    <tr className="bg-surface-alt">
                      <td className="p-2 sticky left-0 bg-surface-alt text-[11px] font-bold uppercase tracking-wide text-good" colSpan={channels.length + 4}>{tierLabel[tier]}</td>
                    </tr>
                    {defs.map(l => {
                      const comb = combinedLine(l.key)
                      const pct = rev > 0 ? comb / rev * 100 : 0
                      return (
                        <tr key={l.key}>
                          <td className="p-2 sticky left-0 bg-surface">{l.label}{l.manual && <span className="ml-2 text-[9px] font-semibold uppercase tracking-wide text-good bg-good-soft rounded px-1.5 py-0.5">Manual</span>}</td>
                          {channels.map(c => moneyCell(l.key, c.key, canEditCell(l.key, c.key, l.manual)))}
                          <td className="text-right p-2 border-l tabular-nums font-medium bg-good-soft/40">{rupees(comb)}</td>
                          <td className="text-right p-2 text-ink-soft tabular-nums">{pct.toFixed(1)}%</td>
                          <td className="text-right p-2 tabular-nums">{bpsEl(pct, l.key, false)}</td>
                        </tr>
                      )
                    })}
                    <tr className={subKey === 'ebitda' ? 'bg-good-soft font-semibold' : 'bg-surface-alt font-semibold'}>
                      <td className={`p-2 sticky left-0 ${subKey === 'ebitda' ? 'bg-good-soft text-good' : 'bg-surface-alt'}`}>{subLabel}</td>
                      {channels.map(c => {
                        const sv = subCh(subKey, c.key), cr = revCh(c.key)
                        return (
                          <td key={c.key} className="text-right p-2 tabular-nums align-top">{rupees(sv)}
                            <div className="text-[10px] text-ink-soft">{cr > 0 ? (sv / cr * 100).toFixed(1) : '0.0'}%</div>
                          </td>
                        )
                      })}
                      <td className={`text-right p-2 border-l tabular-nums ${subKey === 'ebitda' ? 'text-good' : ''}`}>{rupees(subComb)}</td>
                      <td className="text-right p-2 text-ink-soft tabular-nums">{subPct.toFixed(1)}%</td>
                      <td className="text-right p-2 tabular-nums">{bpsEl(subPct, subKey, true)}</td>
                    </tr>
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Unlogged Expenses ──────────────────────────────────────────────────
          Bank spend with no matching Expense record. Compared per CATEGORY against the month's
          committed statement (bank total − logged total, clamped at zero), so a payment logged with a
          rounded amount or paid net of TDS can never be counted twice. Opt-in per month: until it is
          added, the figures above exclude it. */}
      {report?.unlogged && mode === 'actuals' && (
        <div className="mt-4 border rounded-lg p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-semibold">Unlogged Expenses</h2>
            <span className="text-xs text-ink-soft">
              {report.unlogged!.statementsFound > 0
                ? `from ${report.unlogged!.accounts.join(' + ')} · ${monthLabel(month)}`
                : monthLabel(month)}
            </span>
          </div>

          {report.unlogged!.statementsFound === 0 ? (
            <p className="text-sm text-ink-soft mt-2">
              No bank statement has been committed for {monthLabel(month)}, so there is nothing to compare against.
              Upload and commit it on the Bank Statements page to see what the team missed logging.
            </p>
          ) : report.unlogged!.rows.length === 0 ? (
            <p className="text-sm text-good mt-2">
              Every bank debit that would affect this P&L is already logged as an expense, to the rupee. Nothing to adjust.
            </p>
          ) : (
            <>
              <p className="text-sm text-ink-soft mt-2">
                Across {report.unlogged!.rows.length} categor{report.unlogged!.rows.length === 1 ? 'y' : 'ies'} the bank
                and the expense log disagree by <b>{rupees(report.unlogged!.total)}</b> net.
                Applying it makes the <b>statement authoritative for every category it covers</b> — each one below is
                restated to its bank total, while categories the statement does not mention keep what was logged.
                Rows are grouped by the P&amp;L line they feed, since several categories can share one line.
                {report.unlogged!.applied
                  ? ' It is included in the figures above, spread across channels by revenue share.'
                  : ' It is NOT in the figures above.'}
                {' '}Categories costed elsewhere (raw materials, packing, wages, capex, transfers) are never counted here.
                {' '}Money out with <b>no tag</b> is counted under Others as “Untagged bank spend” — tag those rows on the bank statement to move them to their real line (or out of MIS, if they are raw materials, wages or transfers).
              </p>
              <div className="overflow-x-auto mt-2">
                <table className="min-w-full text-sm">
                  <thead>
                    <tr className="text-left text-ink-faint text-[11px] uppercase tracking-wide">
                      <th className="p-1 pr-4">MIS line / category</th>
                      <th className="p-1 pr-4 text-right">Bank</th>
                      <th className="p-1 pr-4 text-right">Logged</th>
                      <th className="p-1 pr-4 text-right">Difference</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unloggedGroups.map(g => (
                      <Fragment key={g.misLine}>
                        <tr className="border-t border-line font-semibold">
                          <td className="p-1 pr-4">{lineLabel(g.misLine)}</td>
                          <td className="p-1 pr-4 text-right tabular-nums">{rupees(g.bank)}</td>
                          <td className="p-1 pr-4 text-right tabular-nums">{rupees(g.logged)}</td>
                          <td className={`p-1 pr-4 text-right tabular-nums ${g.adjustment < 0 ? 'text-ink-soft' : ''}`}>
                            {g.adjustment > 0 ? '+' : ''}{rupees(g.adjustment)}
                          </td>
                        </tr>
                        {g.rows.length > 1 && g.rows.map(r => (
                          <tr key={r.categoryKey} className="text-ink-soft">
                            <td className="p-1 pr-4 pl-5">{r.categoryLabel}</td>
                            <td className="p-1 pr-4 text-right tabular-nums">{rupees(r.bankTotal)}</td>
                            <td className="p-1 pr-4 text-right tabular-nums">{rupees(r.loggedTotal)}</td>
                            <td className="p-1 pr-4 text-right tabular-nums">
                              {r.adjustment > 0 ? '+' : ''}{rupees(r.adjustment)}
                            </td>
                          </tr>
                        ))}
                      </Fragment>
                    ))}
                    <tr className="border-t-2 border-line font-semibold">
                      <td className="p-1 pr-4" colSpan={3}>Net</td>
                      <td className="p-1 pr-4 text-right tabular-nums">
                        {report.unlogged!.total > 0 ? '+' : ''}{rupees(report.unlogged!.total)}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div className="mt-3 flex items-center gap-3">
                {!ro && <button
                  onClick={() => toggleUnlogged(!report.unlogged!.applied)}
                  disabled={unloggedBusy}
                  className={`px-3 py-1.5 rounded text-sm font-medium disabled:opacity-50 ${
                    report.unlogged!.applied ? 'border border-line' : 'bg-ink text-canvas'}`}
                >
                  {unloggedBusy ? 'Working…'
                    : report.unlogged!.applied ? 'Remove from MIS'
                    : `Add unlogged expenses from bank statement (${report.unlogged!.total > 0 ? '+' : ''}${rupees(report.unlogged!.total)})`}
                </button>}
                {report.unlogged!.applied && <span className="text-xs text-good">Included in the figures above.</span>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
