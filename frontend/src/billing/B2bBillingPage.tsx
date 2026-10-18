import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost, apiGetBlob } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'
import { toBase64 } from '../lib/fileBase64'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import Card from '../ui/Card'
import Badge, { type BadgeTone } from '../ui/Badge'
import SegmentedControl from '../ui/SegmentedControl'
import FillRing from '../ui/FillRing'

// B2B Billing register — "what is my GRN value for this period". The GRN is the source of truth: every GRN line
// counts at the value printed on the GRN, dated by its invoice date (else the GRN date), whether or not the PO is in
// MFlow or a dispatch was recorded. One flat row per invoice (invoice no. and PO no. side by side, no PO grouping);
// a dispatched invoice with no GRN yet stays "awaiting GRN" and can take an uploaded GRN right on its row.
// GST-inclusive, no charts by design. plant_manager only (routes/billing.ts).
// Specs: docs/superpowers/specs/2026-10-08-b2b-billing-grn-source-of-truth.md, 2026-10-18-b2b-billing-upload-grn-flat-rows.md

type RowStatus = 'received' | 'short' | 'excess' | 'awaiting' | 'no_dispatch' | 'no_po'
interface Candidate { challanId: string; invoiceNo: string | null; dispatchedAt: string | null; invoiceValue: number }
interface Pin { grnReceiptId: string; fileHash: string; parsedInvoiceNos: string[]; candidates: Candidate[] }
interface Row {
  rowId: string; date: string | null; dateSource: 'invoice' | 'grn' | 'dispatch'
  invoiceNo: string | null; invoiceNoSource: 'dispatch' | 'grn' | 'credit_note'
  poNumbers: string[]; clientGstin: string; clientName: string | null; customer: string; channel: string | null
  orderedValue: number | null; orderedPos: { poNumber: string; value: number }[]
  invoiceValue: number | null; grnValue: number | null; variance: number | null; grnUnits: number | null
  status: RowStatus; unpricedLines: number; amountMismatch: boolean
  challanIds: string[]; invoiceIds: string[]; grnDocs: { id: string; fileUrl: string | null; grnNumber: string | null }[]
  matchedByQty: boolean; pin: Pin | null
}
// Per PO, lifetime. receivedUnits null = no GRN yet, so no fill rate (not 0%). dispatches: every dispatch, any period, oldest first.
interface PoTotal { ordered: number; grnToDate: number; fillRate: number | null; orderedUnits: number; receivedUnits: number | null; dispatches: { challanId: string; dispatchedAt: string }[] }
interface Undated {
  grnDocId: string; lineIdx: number; fileUrl: string | null; grnNumber: string | null; uploadedAt: string
  clientGstin: string; customer: string; channel: string | null
  invoiceNo: string | null; clientSku: string; qty: number; value: number | null
}

const CHANNELS = [
  { key: 'firstclub', label: 'FirstClub' },
  { key: 'noice', label: 'Noice' },
  { key: 'blinkit', label: 'Blinkit' },
] as const
const channelLabel = (c: string | null) => CHANNELS.find(x => x.key === c)?.label ?? 'Untagged'

type Period = 'this_month' | 'last_month' | 'custom'
type StatusFilter = 'all' | RowStatus | 'no_grn_dispatch' | 'check'
const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'received', label: 'Received' },
  { key: 'short', label: 'Short' },
  { key: 'excess', label: 'Excess' },
  { key: 'awaiting', label: 'Awaiting GRN' },
  { key: 'no_grn_dispatch', label: 'GRN, no dispatch' },
  { key: 'check', label: 'Check' },
]
const statusBadge: Record<RowStatus, { tone: BadgeTone; label: string; title: string }> = {
  received: { tone: 'good', label: 'received', title: 'GRN quantities match the dispatch' },
  short: { tone: 'bad', label: 'short', title: 'The client received less than we dispatched' },
  excess: { tone: 'warn', label: 'excess', title: 'The client received more than we dispatched' },
  awaiting: { tone: 'neutral', label: 'awaiting GRN', title: 'Dispatched, no GRN from the client yet' },
  no_dispatch: { tone: 'warn', label: 'no dispatch recorded', title: 'The client received goods MFlow has no dispatch for: a traceability gap. Record the dispatch on the floor; never auto-mark it.' },
  no_po: { tone: 'warn', label: 'PO not in system', title: "The GRN's PO was never entered in MFlow. It still counts here." },
}
const dateHint: Record<Row['dateSource'], string> = {
  invoice: 'Invoice date printed on the GRN',
  grn: 'No invoice date on the GRN, so dated by the GRN date',
  dispatch: 'Dated by the dispatch (no GRN yet, or the GRN printed no date)',
}

const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—'
// A YYYY-MM-DD calendar day (already IST) — formatted without a timezone shift.
const fmtDay = (d: string | null) => d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'UTC' }) : '—'

// Local (IST for the user) month window as [from, to) ISO bounds.
function periodRange(p: Period, customFrom: string, customTo: string): { from: string; to: string } | null {
  const now = new Date()
  if (p === 'this_month') return { from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), to: new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString() }
  if (p === 'last_month') return { from: new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString(), to: new Date(now.getFullYear(), now.getMonth(), 1).toISOString() }
  if (!customFrom || !customTo) return null
  const [fy, fm, fd] = customFrom.split('-').map(Number)
  const [ty, tm, td] = customTo.split('-').map(Number)
  const from = new Date(fy, fm - 1, fd), to = new Date(ty, tm - 1, td + 1)   // `to` date is inclusive
  return from < to ? { from: from.toISOString(), to: to.toISOString() } : null
}

export default function B2bBillingPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [undated, setUndated] = useState<Undated[]>([])
  // Period-independent per-PO totals (keyed by canonical MFlow PO number): Ordered ₹, ordered units, dispatch sequence.
  const [poTotals, setPoTotals] = useState<Record<string, PoTotal>>({})
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState('')
  const [period, setPeriod] = useStickyState('billing.period', 'this_month') as [Period, (v: Period) => void]
  const [customFrom, setCustomFrom] = useStickyState('billing.from')
  const [customTo, setCustomTo] = useStickyState('billing.to')
  const [channel, setChannel] = useStickyState('billing.channel')            // '' all · key · 'untagged'
  const [customer, setCustomer] = useStickyState('billing.customer')
  const [statusFilter, setStatusFilter] = useStickyState('billing.status', 'all') as [StatusFilter, (v: StatusFilter) => void]
  const [poQ, setPoQ] = useStickyState('billing.po')
  const [invQ, setInvQ] = useStickyState('billing.inv')
  const [openPin, setOpenPin] = useState<string | null>(null)
  const [openUpload, setOpenUpload] = useState<string | null>(null)

  const range = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo])

  const load = useCallback(async () => {
    if (!range) return
    setErr('')
    try {
      const r = await apiGet<{ rows: Row[]; undated: Undated[]; poTotals?: Record<string, PoTotal> }>(`/billing/register?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`)
      setRows(r.rows); setUndated(r.undated); setPoTotals(r.poTotals ?? {})
    } catch { setErr('Could not load the billing register.') }
    finally { setLoaded(true) }
  }, [range])
  useEffect(() => { load() }, [load])

  const customers = useMemo(() => [...new Set([...rows.map(r => r.customer), ...undated.map(u => u.customer)])].sort(), [rows, undated])
  usePruneStaleFilter(customer, setCustomer, customers, loaded)

  const channelOk = (ch: string | null) => !channel || (channel === 'untagged' ? ch == null : ch === channel)
  // Every filter except channel — the per-channel split below uses this so it stays visible under a channel filter.
  const otherOk = (r: Row) =>
    (!customer || r.customer === customer) &&
    (!poQ.trim() || r.poNumbers.some(p => p.toLowerCase().includes(poQ.trim().toLowerCase()))) &&
    (!invQ.trim() || (r.invoiceNo ?? '').toLowerCase().includes(invQ.trim().toLowerCase())) &&
    (statusFilter === 'all' ? true
      : statusFilter === 'no_grn_dispatch' ? r.status === 'no_dispatch' || r.status === 'no_po'
      : statusFilter === 'check' ? r.amountMismatch || r.unpricedLines > 0
      : r.status === statusFilter)

  const filtered = useMemo(() => rows.filter(r => channelOk(r.channel) && otherOk(r)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [rows, channel, customer, poQ, invQ, statusFilter])

  const totals = useMemo(() => {
    const sum = (xs: (number | null)[]) => xs.reduce<number>((s, x) => s + (x ?? 0), 0)
    // Ordered is the WHOLE PO's value on every invoice of that PO, so the total counts each PO once.
    const orderedByPo = new Map<string, number>()
    for (const r of filtered) for (const p of r.orderedPos) orderedByPo.set(p.poNumber, p.value)
    return {
      ordered: sum([...orderedByPo.values()]),
      grn: sum(filtered.map(r => r.grnValue)),
      grnRows: filtered.filter(r => r.grnValue != null).length,
      invoiced: sum(filtered.map(r => r.invoiceValue)),
      awaiting: sum(filtered.filter(r => r.status === 'awaiting').map(r => r.invoiceValue)),
      awaitingRows: filtered.filter(r => r.status === 'awaiting').length,
      variance: sum(filtered.map(r => r.variance)),
      noDispatch: filtered.filter(r => r.status === 'no_dispatch' || r.status === 'no_po').length,
      check: filtered.filter(r => r.amountMismatch || r.unpricedLines > 0).length,
      pos: orderedByPo.size,
    }
  }, [filtered])
  // The issued invoice, in a new tab. The tab is opened at click time (before the fetch) so a popup blocker lets it
  // through, then pointed at the PDF. Opened WITHOUT noopener and revoked late, so the viewer's own download button
  // can still read the blob — a noopener tab or an early revoke is what made it fail with a "network error".
  async function openInvoice(ids: string[]) {
    const tab = window.open('', '_blank')
    try {
      const url = URL.createObjectURL(await apiGetBlob(`/challans/invoices/pdf?ids=${ids.join(',')}`))
      if (tab) tab.location.href = url; else window.open(url, '_blank')
      setTimeout(() => URL.revokeObjectURL(url), 30 * 60_000)
    } catch {
      tab?.close()
      setErr('Could not open the invoice PDF.')
    }
  }

  // Fill % of ONE invoice: the units its GRN acknowledges ÷ its PO's ordered units, so a PO's rows add up to the PO's
  // fill. null until a GRN is in (an unreceived invoice isn't a 0% fill) or when the PO isn't in MFlow.
  const fillOf = useCallback((r: Row): number | null => {
    const ou = r.orderedPos.reduce((s, p) => s + (poTotals[p.poNumber]?.orderedUnits ?? 0), 0)
    return r.grnUnits != null && ou > 0 ? r.grnUnits / ou : null
  }, [poTotals])

  // Filtering by PO: one summary row per matching PO on top, and that PO's invoices oldest first, numbered by
  // dispatch ("Dispatch 2 of 3" — counted over the PO's dispatches in ANY period).
  const poMode = poQ.trim() !== ''
  const shown = useMemo(() => poMode
    ? [...filtered].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || (a.invoiceNo ?? '').localeCompare(b.invoiceNo ?? ''))
    : filtered, [filtered, poMode])
  const poSummaries = useMemo(() => {
    if (!poMode) return []
    const q = poQ.trim().toLowerCase()
    const pos = [...new Set(filtered.flatMap(r => r.orderedPos.map(p => p.poNumber)))].filter(p => p.toLowerCase().includes(q) && poTotals[p]).sort()
    const sum = (xs: (number | null)[]) => xs.reduce<number>((s, x) => s + (x ?? 0), 0)
    return pos.map(po => {
      const t = poTotals[po]
      const rs = filtered.filter(r => r.orderedPos.some(p => p.poNumber === po))
      const inPeriod = new Set(rs.flatMap(r => r.challanIds))
      const withGrn = rs.filter(r => r.grnUnits != null)
      return {
        po, ordered: t.ordered, grnToDate: t.grnToDate, dispatches: t.dispatches.length,
        outside: t.dispatches.filter(d => !inPeriod.has(d.challanId)).length,
        invoiced: sum(rs.map(r => r.invoiceValue)), grn: sum(rs.map(r => r.grnValue)), variance: sum(rs.map(r => r.variance)),
        anyGrn: withGrn.length > 0,
        fill: withGrn.length && t.orderedUnits > 0 ? sum(withGrn.map(r => r.grnUnits)) / t.orderedUnits : null,
        channel: rs[0]?.channel ?? null, customer: rs[0]?.customer ?? '', clientName: rs[0]?.clientName ?? null,
      }
    })
  }, [filtered, poMode, poQ, poTotals])
  const dispatchSeq = (r: Row): string | null => {
    for (const p of r.orderedPos) {
      const ds = poTotals[p.poNumber]?.dispatches ?? []
      const i = ds.findIndex(d => r.challanIds.includes(d.challanId))
      if (i >= 0) return `Dispatch ${i + 1} of ${ds.length}`
    }
    return null
  }

  // Per-channel GRN split ignores the channel filter on purpose: the whole picture stays one glance away.
  const byChannel = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of rows) {
      if (!otherOk(r)) continue
      const k = r.channel ?? 'untagged'
      m.set(k, (m.get(k) ?? 0) + (r.grnValue ?? 0))
    }
    return [...CHANNELS.map(c => ({ key: c.key as string, label: c.label })), { key: 'untagged', label: 'Untagged' }]
      .map(c => ({ ...c, value: m.get(c.key) ?? 0 }))
      .filter(c => c.key !== 'untagged' || c.value > 0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, customer, poQ, invQ, statusFilter])
  const undatedShown = useMemo(() => undated.filter(u => channelOk(u.channel) && (!customer || u.customer === customer)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [undated, channel, customer])

  const exportCsv = () => downloadCsv(`b2b-billing-${csvStamp()}.csv`, toCsv(filtered, [
    { header: 'Invoice date', value: r => r.date ?? '' },
    { header: 'Dated by', value: r => r.dateSource },
    { header: 'Invoice no', value: r => r.invoiceNo ?? 'PENDING' },
    { header: 'PO no', value: r => r.poNumbers.join(' / ') },
    { header: 'Channel', value: r => channelLabel(r.channel) },
    { header: 'Customer', value: r => r.customer },
    { header: 'Client GSTIN', value: r => r.clientGstin },
    { header: 'Ordered value, whole PO (incl GST)', value: r => r.orderedValue },
    { header: 'Invoice value (incl GST)', value: r => r.invoiceValue },
    { header: 'GRN value (incl GST)', value: r => r.grnValue },
    { header: 'Variance', value: r => r.variance },
    { header: 'Status', value: r => statusBadge[r.status].label + (r.matchedByQty ? ' (matched by qty)' : '') },
    { header: 'GRN no', value: r => r.grnDocs.map(g => g.grnNumber).filter(Boolean).join(' / ') },
    { header: 'Check', value: r => [r.amountMismatch && 'amount mismatch', r.unpricedLines && `${r.unpricedLines} unpriced line(s)`].filter(Boolean).join('; ') },
  ]))

  const th = 'text-left text-[10.5px] uppercase tracking-wide font-bold text-ink-faint px-3 py-2 whitespace-nowrap'
  const thNum = `${th} text-right`
  const td = 'px-3 py-2 text-sm border-t border-line'
  const tdNum = `${td} text-right tabular-nums whitespace-nowrap`
  const ctl = 'text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg'

  return (
    <div className="min-h-screen max-w-[1400px] mx-auto p-4 text-ink">
      <h1 className="font-display text-xl font-bold tracking-tight">B2B Billing</h1>
      <p className="text-xs text-ink-faint mb-3 leading-relaxed">
        GRN value for the period, GST-inclusive, read off the client's GRNs and dated by the <b className="text-ink-soft">invoice date</b> on each GRN line (the GRN date when there is none).
        Every GRN counts, even when its PO isn't in MFlow or no dispatch was recorded. Dispatched invoices still waiting for a GRN are listed too.
      </p>

      {/* Filters */}
      <Card className="p-3 mb-3 space-y-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[11px] uppercase tracking-wide font-bold text-ink-faint">Period</span>
          <SegmentedControl options={[{ value: 'this_month', label: 'This month' }, { value: 'last_month', label: 'Last month' }, { value: 'custom', label: 'Custom' }]}
            value={period} onChange={setPeriod} />
          {period === 'custom' && (
            <span className="flex items-center gap-1 text-xs text-ink-soft">
              <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)} className={ctl} aria-label="From date" />
              <span>–</span>
              <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)} className={ctl} aria-label="To date" />
            </span>
          )}
          <span className="ml-auto"><CsvButton onClick={exportCsv} label="Export CSV" disabled={!filtered.length} /></span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="flex items-center gap-1 text-xs text-ink-faint">Channel
            <select value={channel} onChange={e => setChannel(e.target.value)} className={ctl}>
              <option value="">All</option>
              {CHANNELS.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
              <option value="untagged">Untagged</option>
            </select>
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">Customer
            <select value={customer} onChange={e => setCustomer(e.target.value)} className={`${ctl} max-w-[12rem]`}>
              <option value="">All</option>
              {customers.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">PO no.
            <input value={poQ} onChange={e => setPoQ(e.target.value)} className={`${ctl} w-32`} />
          </label>
          <label className="flex items-center gap-1 text-xs text-ink-faint">Invoice no.
            <input value={invQ} onChange={e => setInvQ(e.target.value)} className={`${ctl} w-32`} />
          </label>
        </div>
        <SegmentedControl options={STATUS_FILTERS.map(g => ({ value: g.key, label: g.label }))} value={statusFilter} onChange={setStatusFilter} />
      </Card>

      {/* Totals — follow the filters */}
      <Card className="p-3 mb-3 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
          <span><span className="text-ink-faint text-xs">GRN value (incl GST) </span><b className="font-display text-lg tabular-nums">{inr(totals.grn)}</b></span>
          <span className="text-ink-soft text-xs">{totals.grnRows} invoices with a GRN</span>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-1 mt-1 text-xs text-ink-soft tabular-nums">
          <span>Invoiced <b className="text-ink">{inr(totals.invoiced)}</b></span>
          <span>Awaiting GRN <b className="text-ink">{inr(totals.awaiting)}</b>{totals.awaitingRows ? ` (${totals.awaitingRows})` : ''}</span>
          <span>Variance <b className="text-ink">{inr(totals.variance)}</b></span>
          {totals.noDispatch > 0 && <span className="text-warn">{totals.noDispatch} GRN{totals.noDispatch === 1 ? '' : 's'} with no dispatch recorded</span>}
          {totals.check > 0 && <span className="text-warn">{totals.check} to check</span>}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1 text-xs text-ink-faint tabular-nums">
          {byChannel.map(c => <span key={c.key} className={c.key === 'untagged' ? 'text-warn' : ''}>{c.label} {inr(c.value)}</span>)}
        </div>
      </Card>

      {err && <p className="text-sm text-bad mb-3">{err}</p>}
      {period === 'custom' && !range && <p className="text-sm text-ink-faint mb-3">Pick a from and to date.</p>}

      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr>
            <th className={th}>Invoice date</th><th className={th}>Invoice no.</th><th className={th}>PO no.</th>
            <th className={th}>Channel</th><th className={th}>Customer</th>
            <th className={thNum} title="Full ordered value of the invoice's PO, incl GST — repeats on each invoice of the PO; the total counts each PO once">Ordered ₹</th><th className={thNum}>Invoice ₹</th><th className={thNum}>GRN ₹</th><th className={thNum}>Var ₹</th>
            <th className={thNum} title="Units this invoice's GRN acknowledges ÷ units ordered on its PO. A PO's invoices add up to its fill — filter by PO no. to see the PO summary">Fill %</th>
            <th className={th}>Status</th>
          </tr></thead>
          <tbody>
            {poSummaries.map(g => (
              <tr key={`po:${g.po}`} className="bg-surface-alt">
                <td className={`${td} whitespace-nowrap text-xs text-ink-soft`}>PO summary</td>
                <td className={`${td} whitespace-nowrap text-xs text-ink-faint`}>
                  {g.dispatches} dispatch{g.dispatches === 1 ? '' : 'es'}{g.outside > 0 && <span title="Dispatches of this PO dated outside the selected period"> ({g.outside} outside this period)</span>}
                </td>
                <td className={`${td} whitespace-nowrap font-semibold`}>{g.po}</td>
                <td className={`${td} whitespace-nowrap ${g.channel ? '' : 'text-warn'}`}>{channelLabel(g.channel)}</td>
                <td className={`${td} max-w-[14rem] truncate`} title={g.clientName ?? undefined}>{g.customer}</td>
                <td className={`${tdNum} font-semibold`}>{inr(g.ordered)}</td>
                <td className={`${tdNum} font-semibold`}>{inr(g.invoiced)}</td>
                <td className={`${tdNum} font-semibold`}>{g.anyGrn ? inr(g.grn) : '—'}</td>
                <td className={`${tdNum} font-semibold ${g.variance ? 'text-bad' : ''}`}>{g.anyGrn ? inr(g.variance) : '—'}</td>
                <td className={tdNum} title="Sum of the Fill % of this PO's invoices below"><FillRing pct={g.fill == null ? null : g.fill * 100} label={g.fill == null ? '—' : `${Math.round(g.fill * 100)}%`} /></td>
                <td className={`${td} whitespace-nowrap text-xs`}>
                  {g.ordered > 0 && <span title="Every GRN filed against this PO, in any period">GRNed to date <b>{inr(g.grnToDate)}</b> · {Math.round((g.grnToDate / g.ordered) * 100)}%</span>}
                </td>
              </tr>
            ))}
            {shown.map(r => {
              const fill = fillOf(r)
              const seq = poMode ? dispatchSeq(r) : null
              return (
              <Fragment key={r.rowId}>
              <tr>
                <td className={`${td} whitespace-nowrap`} title={dateHint[r.dateSource]}>
                  {fmtDay(r.date)}
                  {r.dateSource !== 'invoice' && <span className="ml-1 text-[10px] text-ink-faint">{r.dateSource === 'grn' ? 'GRN date' : 'dispatch'}</span>}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.invoiceNo
                    ? <span className="font-medium">{r.invoiceNo}</span>
                    : <span className="text-ink-faint italic">pending</span>}
                  {r.invoiceNoSource === 'grn' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number read off the client's GRN copy">from GRN</span>}
                  {r.invoiceNoSource === 'credit_note' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number entered on the Credit Notes screen">from credit note</span>}
                  {seq && <span className="block text-[10px] text-ink-faint">{seq}</span>}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.poNumbers.length === 0
                    ? <span className="text-ink-faint">—</span>
                    : r.poNumbers.length === 1
                      ? r.poNumbers[0]
                      : <span title={r.poNumbers.join(', ')}>{r.poNumbers[0]} <span className="text-ink-faint">+{r.poNumbers.length - 1}</span></span>}
                </td>
                <td className={`${td} whitespace-nowrap ${r.channel ? '' : 'text-warn'}`}>{channelLabel(r.channel)}</td>
                <td className={`${td} max-w-[14rem] truncate`} title={r.clientName ?? r.clientGstin}>{r.customer}</td>
                <td className={tdNum} title="Full ordered value of this invoice's PO, incl GST — repeats on each invoice of the PO; the total counts each PO once">{inr(r.orderedValue)}</td>
                <td className={tdNum}>
                  {r.invoiceIds.length
                    ? <button type="button" onClick={() => openInvoice(r.invoiceIds)} className="text-accent hover:underline tabular-nums"
                        title="Open the tax invoice PDF in a new tab">{inr(r.invoiceValue)}</button>
                    : inr(r.invoiceValue)}
                </td>
                <td className={`${tdNum} font-semibold`}>
                  {inr(r.grnValue)}
                  {r.grnDocs.filter(g => g.fileUrl).map(g => (
                    <a key={g.id} href={g.fileUrl!} target="_blank" rel="noreferrer" className="block text-[10px] font-normal text-accent hover:underline">{g.grnNumber ?? 'GRN'}</a>
                  ))}
                </td>
                <td className={`${tdNum} ${r.variance ? 'text-bad' : ''}`}>{r.variance == null ? '—' : inr(r.variance)}</td>
                <td className={tdNum} title="Units this invoice's GRN acknowledges ÷ units ordered on its PO">{fill == null ? '—' : `${Math.round(fill * 100)}%`}</td>
                <td className={`${td} whitespace-nowrap`}>
                  <span title={statusBadge[r.status].title}><Badge tone={statusBadge[r.status].tone}>{statusBadge[r.status].label}</Badge></span>
                  {r.matchedByQty && <span className="ml-1.5 text-[10px] text-ink-faint" title="Pinned to this invoice by quantities — the GRN copy had no readable invoice number">by qty</span>}
                  {r.amountMismatch && <span className="ml-1.5 text-[10px] font-bold text-warn" title="A line's printed total doesn't match qty × rate + GST. The printed total is counted; check the GRN for a misread digit.">check</span>}
                  {r.unpricedLines > 0 && <span className="ml-1.5 text-[10px] font-bold text-warn" title="Lines with no rate on the GRN or the PO — counted as ₹0">{r.unpricedLines} unpriced</span>}
                  {r.pin && <button type="button" onClick={() => setOpenPin(p => p === r.rowId ? null : r.rowId)} className="ml-1.5 text-[11px] text-accent hover:underline">match dispatch</button>}
                  {r.status === 'awaiting' && r.challanIds.length > 0 && (
                    <button type="button" onClick={() => setOpenUpload(p => p === r.rowId ? null : r.rowId)}
                      className="ml-1.5 text-[11px] font-semibold text-accent hover:underline" title="The client's GRN didn't arrive by email? Upload it here and it's attached to this invoice">Upload GRN</button>
                  )}
                </td>
              </tr>
              {r.pin && openPin === r.rowId && (
                <tr><td colSpan={11} className="px-3 pb-3 border-t border-line bg-surface-alt/50">
                  <PinCard row={r} pin={r.pin} onDone={() => { setOpenPin(null); load() }} />
                </td></tr>
              )}
              {openUpload === r.rowId && (
                <tr><td colSpan={11} className="px-3 pb-3 border-t border-line bg-surface-alt/50">
                  <UploadGrnCard row={r} onDone={() => { setOpenUpload(null); load() }} onCancel={() => setOpenUpload(null)} />
                </td></tr>
              )}
              </Fragment>
              )
            })}
            {loaded && !filtered.length && (
              <tr><td colSpan={11} className={`${td} text-center text-ink-faint py-6`}>No invoices match.</td></tr>
            )}
          </tbody>
          {filtered.length > 0 && (
            <tfoot><tr className="font-bold">
              <td className={td} colSpan={5}>Total ({filtered.length} invoice{filtered.length === 1 ? '' : 's'}, {totals.pos} PO{totals.pos === 1 ? '' : 's'})</td>
              <td className={tdNum} title="Each PO counted once">{inr(totals.ordered)}</td>
              <td className={tdNum}>{inr(totals.invoiced)}</td>
              <td className={tdNum}>{inr(totals.grn)}</td>
              <td className={tdNum}>{inr(totals.variance)}</td>
              <td className={td}></td>
              <td className={td}></td>
            </tr></tfoot>
          )}
        </table>
      </Card>

      {undatedShown.length > 0 && (
        <div className="mt-5">
          <h2 className="font-display font-bold mb-1">GRN lines with no date <span className="text-ink-faint font-normal text-sm">({undatedShown.length})</span></h2>
          <p className="text-xs text-ink-faint mb-2">The GRN printed neither an invoice date nor a GRN date, so these aren't in any period's total yet. Enter the invoice date from the GRN.</p>
          <Card className="overflow-x-auto">
            <table className="w-full">
              <thead><tr>
                <th className={th}>Filed</th><th className={th}>GRN</th><th className={th}>Customer</th><th className={th}>Invoice no.</th>
                <th className={th}>SKU</th><th className={thNum}>Qty</th><th className={thNum}>GRN ₹</th><th className={th}>Invoice date</th>
              </tr></thead>
              <tbody>{undatedShown.map(u => <UndatedRow key={`${u.grnDocId}|${u.lineIdx}`} u={u} onDone={load} td={td} tdNum={tdNum} ctl={ctl} />)}</tbody>
            </table>
          </Card>
        </div>
      )}
    </div>
  )
}

function UndatedRow({ u, onDone, td, tdNum, ctl }: { u: Undated; onDone: () => void; td: string; tdNum: string; ctl: string }) {
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const save = async () => {
    if (!date) return
    setBusy(true); setMsg('')
    try {
      await apiPost('/billing/grn-line-date', { grnDocId: u.grnDocId, lineIdx: u.lineIdx, date })
      onDone()
    } catch (e) {
      const code = (() => { try { return JSON.parse((e as Error).message).error } catch { return '' } })()
      setMsg(code === 'stale' ? 'Already dated — refresh.' : 'Could not save.')
    } finally { setBusy(false) }
  }
  return (
    <tr>
      <td className={`${td} whitespace-nowrap`}>{fmtDate(u.uploadedAt)}</td>
      <td className={`${td} whitespace-nowrap`}>{u.fileUrl ? <a href={u.fileUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">{u.grnNumber ?? 'open'}</a> : (u.grnNumber ?? '—')}</td>
      <td className={td}>{u.customer}</td>
      <td className={`${td} whitespace-nowrap`}>{u.invoiceNo ?? '—'}</td>
      <td className={td}>{u.clientSku}</td>
      <td className={tdNum}>{u.qty}</td>
      <td className={tdNum}>{inr(u.value)}</td>
      <td className={`${td} whitespace-nowrap`}>
        <input type="date" value={date} onChange={e => setDate(e.target.value)} className={ctl} aria-label="Invoice date" />
        <button type="button" disabled={!date || busy} onClick={save} className="ml-2 text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">Save</button>
        {msg && <span className="ml-2 text-xs text-bad">{msg}</span>}
      </td>
    </tr>
  )
}

// Pin a GRN-only row to the dispatch it receipts (its GRN is filed against an MFlow PO whose dispatch carries a
// different or pending invoice number). Pinning joins the row to that invoice; nothing changes until confirmed.
function PinCard({ row, pin: u, onDone }: { row: Row; pin: Pin; onDone: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(u.candidates.length === 1 ? [u.candidates[0].challanId] : []))
  const [useNo, setUseNo] = useState(false)          // also set one picked invoice's number from this GRN
  const [target, setTarget] = useState('')           // which picked challan takes it
  const [grnNo, setGrnNo] = useState(u.parsedInvoiceNos[0] ?? '')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const toggle = (id: string) => setPicked(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const pickedList = u.candidates.filter(c => picked.has(c.challanId))
  const targetCand = pickedList.length === 1 ? pickedList[0] : pickedList.find(c => c.challanId === target)

  const save = async () => {
    if (!pickedList.length) return
    if (useNo) {
      if (!targetCand || !grnNo) return
      if (!window.confirm(`Change invoice ${targetCand.invoiceNo ?? '(pending)'} to ${grnNo}, as printed on the GRN? This updates the dispatch record everywhere.`)) return
    }
    setBusy(true); setMsg('')
    try {
      await apiPost('/billing/grn-attribution', {
        grnReceiptId: u.grnReceiptId, fileHash: u.fileHash, challanIds: pickedList.map(c => c.challanId),
        ...(useNo && targetCand ? { useGrnInvoiceNo: { challanId: targetCand.challanId, invoiceNo: grnNo, expectedInvoiceNo: targetCand.invoiceNo } } : {}),
      })
      onDone()
    } catch (e) {
      const code = (() => { try { return JSON.parse((e as Error).message).error } catch { return '' } })()
      setMsg(code === 'stale' ? 'That invoice changed since this page loaded — refresh and try again.'
        : code === 'duplicate_invoice_no' ? 'Another dispatch already carries that invoice number.'
        : 'Could not save.')
    } finally { setBusy(false) }
  }

  return (
    <div className="pt-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="text-ink-soft">GRN cites invoice <b className="text-ink">{u.parsedInvoiceNos.join(', ') || row.invoiceNo || '—'}</b> on PO <b className="text-ink">{row.poNumbers.join(', ')}</b></span>
      </div>
      {u.candidates.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          <p className="text-xs text-ink-faint">Which dispatch(es) does this GRN receipt? Tick more than one if it covers several.</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {u.candidates.map(c => (
              <label key={c.challanId} className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={picked.has(c.challanId)} onChange={() => toggle(c.challanId)} />
                {fmtDate(c.dispatchedAt)} · {c.invoiceNo ?? <i className="text-ink-faint">pending invoice no.</i>} · {inr(c.invoiceValue)}
              </label>
            ))}
          </div>
          {u.parsedInvoiceNos.length > 0 && (
            <label className="flex flex-wrap items-center gap-1.5 text-xs text-ink-soft">
              <input type="checkbox" checked={useNo} onChange={e => setUseNo(e.target.checked)} disabled={!pickedList.length} />
              Also set the invoice no. of
              {pickedList.length > 1
                ? <select value={target} onChange={e => setTarget(e.target.value)} className="border border-line rounded px-1 py-0.5 bg-surface">
                    <option value="">pick…</option>
                    {pickedList.map(c => <option key={c.challanId} value={c.challanId}>{c.invoiceNo ?? `pending (${fmtDate(c.dispatchedAt)})`}</option>)}
                  </select>
                : <b className="text-ink">{pickedList[0]?.invoiceNo ?? 'the pending invoice'}</b>}
              to
              {u.parsedInvoiceNos.length > 1
                ? <select value={grnNo} onChange={e => setGrnNo(e.target.value)} className="border border-line rounded px-1 py-0.5 bg-surface">
                    {u.parsedInvoiceNos.map(n => <option key={n} value={n}>{n}</option>)}
                  </select>
                : <b className="text-ink">{grnNo}</b>}
              (from the GRN)
            </label>
          )}
          <div className="flex items-center gap-2">
            <button type="button" disabled={!pickedList.length || busy || (useNo && (!targetCand || !grnNo))} onClick={save}
              className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">Save match</button>
            {msg && <span className="text-xs text-bad">{msg}</span>}
          </div>
        </div>
      ) : <p className="text-xs text-ink-faint mt-1">Record the dispatch for this PO first; the GRN will match automatically.</p>}
    </div>
  )
}

// "Upload GRN" on an awaiting invoice: the safety net for when the client's GRN email never got filed. Parse the file
// (same parsers as /upload-grn), then attach it to THIS row's dispatch, whatever invoice number the GRN prints. If
// the GRN names a different PO / invoice / client, the server answers needsConfirm and nothing is written until the
// person ticks "attach anyway" (spec 2026-10-18 §1).
interface Parsed { fileHash: string; parsedPoNumber: string | null; parsedLines: { clientSku: string; receivedQty: number }[] }
interface NeedsConfirm {
  warnings: string[]; attachedTo: string[]; alreadyInMflow: boolean
  printed: { poNumber: string | null; invoiceNos: string[]; grnNumber: string | null; gstin: string | null }
  row: { poNumbers: string[]; invoiceNos: string[]; gstin: string }
}
const WARNING_TEXT: Record<string, (c: NeedsConfirm) => string> = {
  po_mismatch: c => `The GRN says PO ${c.printed.poNumber}; this invoice is on PO ${c.row.poNumbers.join(', ') || '—'}.`,
  invoice_mismatch: c => `The GRN cites invoice ${c.printed.invoiceNos.join(', ')}; this row is invoice ${c.row.invoiceNos.join(', ') || '—'}.`,
  client_mismatch: c => `The GRN is for GSTIN ${c.printed.gstin}; this invoice's client is ${c.row.gstin}.`,
}
const ATTACH_ERRORS: Record<string, string> = {
  grn_parse_failed: 'Could not read that file. Try the PDF, or the Excel sheet if the client sent one.',
  debit_note_not_grn: 'That file is a debit note, not a GRN. Upload it on the Credit Notes page.',
  parse_expired: 'The upload expired. Pick the file again.',
  no_lines: 'No item lines could be read from that GRN.',
  challan_not_found: 'This dispatch is no longer dispatched. Refresh the page.',
}
const errCode = (e: unknown) => { try { return JSON.parse((e as Error).message).error as string } catch { return '' } }

function UploadGrnCard({ row, onDone, onCancel }: { row: Row; onDone: () => void; onCancel: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [parsed, setParsed] = useState<Parsed | null>(null)
  const [check, setCheck] = useState<NeedsConfirm | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [pinMode, setPinMode] = useState<'move' | 'add' | ''>('')

  const attach = async (p: Parsed, opts: { confirm?: boolean; pinMode?: 'move' | 'add' } = {}) => {
    const r = await apiPost<{ ok?: boolean; needsConfirm?: boolean; alreadyInMflow?: boolean } & Partial<NeedsConfirm>>('/billing/attach-grn', {
      fileHash: p.fileHash, challanIds: row.challanIds, ...(opts.confirm ? { confirm: true } : {}), ...(opts.pinMode ? { pinMode: opts.pinMode } : {}),
    })
    if (r.needsConfirm) { setCheck(r as NeedsConfirm); return }
    if (r.alreadyInMflow) window.alert('This GRN was already in MFlow. It is now attached to this invoice.')
    onDone()
  }

  const onFile = async (f: File | undefined) => {
    if (!f) return
    setBusy(true); setMsg(''); setParsed(null); setCheck(null); setConfirmed(false); setPinMode('')
    try {
      const { results } = await apiPost<{ results: (Parsed & { error?: string })[] }>('/grn/resolve', {
        files: [{ fileName: f.name, fileUrl: await uploadGrnPdf(f, orgId), dataBase64: await toBase64(f) }],
      })
      const res = results[0]
      if (!res || res.error || !res.fileHash) { setMsg(ATTACH_ERRORS[res?.error ?? ''] ?? 'Could not read that file.'); return }
      setParsed(res)
      await attach(res)
    } catch (e) {
      setMsg(ATTACH_ERRORS[errCode(e)] ?? 'Could not upload the GRN.')
    } finally { setBusy(false) }
  }

  const confirmAttach = async () => {
    if (!parsed || !check) return
    setBusy(true); setMsg('')
    try { await attach(parsed, { confirm: true, pinMode: pinMode || undefined }) }
    catch (e) { setMsg(ATTACH_ERRORS[errCode(e)] ?? 'Could not attach the GRN.') }
    finally { setBusy(false) }
  }

  const needsTick = !!check && check.warnings.length > 0
  const needsPinMode = !!check && check.attachedTo.length > 0
  return (
    <div className="pt-2 text-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ink-soft">Upload the client's GRN for invoice <b className="text-ink">{row.invoiceNo ?? 'pending'}</b>{row.poNumbers.length > 0 && <> on PO <b className="text-ink">{row.poNumbers.join(', ')}</b></>}</span>
        <label className={`text-xs font-semibold border border-line rounded-lg px-2.5 py-1 ${busy ? 'opacity-40' : 'cursor-pointer hover:bg-surface-alt'}`}>
          {busy ? 'Working…' : parsed ? 'Pick another file' : 'Choose PDF or Excel'}
          <input type="file" className="hidden" disabled={busy}
            accept=".pdf,application/pdf,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.xls,.csv,text/csv"
            onChange={e => { onFile(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        <button type="button" onClick={onCancel} className="text-xs text-ink-faint hover:underline">Cancel</button>
      </div>
      {parsed && (
        <p className="text-xs text-ink-faint">
          Read off the GRN: {parsed.parsedLines.map(l => `${l.clientSku} × ${l.receivedQty}`).join(' · ') || 'no lines'}
        </p>
      )}
      {check && (
        <div className="rounded-lg border border-warn/40 bg-surface p-2.5 space-y-1.5 text-xs">
          {check.alreadyInMflow && <p className="text-ink-soft">This GRN{check.printed.grnNumber ? ` (${check.printed.grnNumber})` : ''} is already in MFlow.</p>}
          {check.warnings.map(w => <p key={w} className="text-warn font-semibold">{WARNING_TEXT[w]?.(check) ?? w}</p>)}
          {needsPinMode && (
            <div className="space-y-1">
              <p className="text-ink-soft">It is already attached to invoice {check.attachedTo.join(', ')}.</p>
              <label className="flex items-center gap-1.5"><input type="radio" name={`pm-${row.rowId}`} checked={pinMode === 'move'} onChange={() => setPinMode('move')} /> Move it to this invoice</label>
              <label className="flex items-center gap-1.5"><input type="radio" name={`pm-${row.rowId}`} checked={pinMode === 'add'} onChange={() => setPinMode('add')} /> Keep it there and attach it here too (one GRN covering both)</label>
            </div>
          )}
          {needsTick && (
            <label className="flex items-center gap-1.5 text-ink">
              <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /> Attach to invoice {row.invoiceNo ?? 'pending'} anyway
            </label>
          )}
          <button type="button" onClick={confirmAttach} disabled={busy || (needsTick && !confirmed) || (needsPinMode && !pinMode)}
            className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">Attach GRN</button>
        </div>
      )}
      {msg && <p className="text-xs text-bad">{msg}</p>}
    </div>
  )
}
