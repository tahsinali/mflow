import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost, apiGetBlob } from '../api/client'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import Card from '../ui/Card'
import Badge, { type BadgeTone } from '../ui/Badge'
import SegmentedControl from '../ui/SegmentedControl'
import FillRing from '../ui/FillRing'

// B2B Billing register — "what is my GRN value for this period". The GRN is the source of truth: every GRN line
// counts at the value printed on the GRN, dated by its invoice date (else the GRN date), whether or not the PO is in
// MFlow or a dispatch was recorded. One row per invoice; a dispatched invoice with no GRN yet stays as "awaiting GRN".
// GST-inclusive, no charts by design. plant_manager only (routes/billing.ts).
// Spec: docs/superpowers/specs/2026-10-08-b2b-billing-grn-source-of-truth.md

type RowStatus = 'received' | 'short' | 'excess' | 'awaiting' | 'no_dispatch' | 'no_po'
interface Candidate { challanId: string; invoiceNo: string | null; dispatchedAt: string | null; invoiceValue: number }
interface Pin { grnReceiptId: string; fileHash: string; parsedInvoiceNos: string[]; candidates: Candidate[] }
interface Row {
  rowId: string; date: string | null; dateSource: 'invoice' | 'grn' | 'dispatch'
  invoiceNo: string | null; invoiceNoSource: 'dispatch' | 'grn' | 'credit_note'
  poNumbers: string[]; clientGstin: string; clientName: string | null; customer: string; channel: string | null
  orderedValue: number | null; orderedPos: { poNumber: string; value: number }[]
  invoiceValue: number | null; grnValue: number | null; variance: number | null
  status: RowStatus; unpricedLines: number; amountMismatch: boolean
  challanIds: string[]; invoiceIds: string[]; grnDocs: { id: string; fileUrl: string | null; grnNumber: string | null }[]
  matchedByQty: boolean; pin: Pin | null
}
// Per PO, lifetime. receivedUnits null = no GRN yet, so no fill rate (not 0%).
interface PoTotal { ordered: number; grnToDate: number; fillRate: number | null; orderedUnits: number; receivedUnits: number | null }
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
  // Period-independent per-PO totals (keyed by canonical MFlow PO number) for the group headers.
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
    }
  }, [filtered])
  // Invoice rows grouped by PO, so a PO's invoices read together. Key = the canonical MFlow PO number(s) when the PO is
  // in MFlow, else the printed PO number(s), else "no PO". Groups newest-first by their latest invoice; rows oldest-first
  // inside, so a PO reads in the order it shipped. The header's "GRNed to date" is lifetime (all GRNs filed against the
  // PO, any period), because a PO's invoices often straddle the period picked here.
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

  const groups = useMemo(() => {
    const m = new Map<string, { key: string; pos: string[]; canon: string[]; rows: Row[] }>()
    for (const r of filtered) {
      const canon = r.orderedPos.map(p => p.poNumber).sort()
      const pos = canon.length ? canon : [...r.poNumbers].sort()
      const key = pos.length ? pos.join('|') : '__none__'
      const g = m.get(key) ?? { key, pos, canon, rows: [] }
      g.rows.push(r); m.set(key, g)
    }
    const sum = (xs: (number | null)[]) => xs.reduce<number>((s, x) => s + (x ?? 0), 0)
    return [...m.values()].map(g => {
      const rowsAsc = [...g.rows].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || (a.invoiceNo ?? '').localeCompare(b.invoiceNo ?? ''))
      const known = g.canon.filter(p => poTotals[p])
      const ordered = known.length ? sum(known.map(p => poTotals[p].ordered)) : null
      const grnToDate = known.length ? sum(known.map(p => poTotals[p].grnToDate)) : null
      // Fill % the Dispatcher's way: units the GRNs acknowledge ÷ units ordered, over the POs that have a GRN.
      const received = known.filter(p => poTotals[p].receivedUnits != null)
      const fillOrdered = sum(received.map(p => poTotals[p].orderedUnits))
      const fill = fillOrdered > 0 ? sum(received.map(p => poTotals[p].receivedUnits)) / fillOrdered : null
      return {
        ...g, rows: rowsAsc, latest: rowsAsc[rowsAsc.length - 1]?.date ?? '',
        ordered, grnToDate, fill,
        invoiced: sum(g.rows.map(r => r.invoiceValue)), grn: sum(g.rows.map(r => r.grnValue)), variance: sum(g.rows.map(r => r.variance)),
        anyInvoice: g.rows.some(r => r.invoiceValue != null), anyGrn: g.rows.some(r => r.grnValue != null), anyVar: g.rows.some(r => r.variance != null),
        channel: g.rows[0].channel, customer: g.rows[0].customer, clientName: g.rows[0].clientName, clientGstin: g.rows[0].clientGstin,
      }
    }).sort((a, b) => b.latest.localeCompare(a.latest) || a.key.localeCompare(b.key))
  }, [filtered, poTotals])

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
            <th className={thNum} title="Full ordered value of the PO, incl GST — shown once, on the PO's header row">Ordered ₹</th><th className={thNum}>Invoice ₹</th><th className={thNum}>GRN ₹</th><th className={thNum}>Var ₹</th>
            <th className={thNum} title="Units the client's GRNs acknowledge ÷ units ordered, once a GRN is in — same as the Dispatcher's Fill %">Fill %</th>
            <th className={th}>Status</th>
          </tr></thead>
          <tbody>
            {groups.map(g => (
              <Fragment key={g.key}>
              <tr className="bg-surface-alt">
                <td className={`${td} whitespace-nowrap`} colSpan={3}>
                  {g.pos.length
                    ? <span className="font-semibold">{g.pos.join(', ')}</span>
                    : <span className="font-semibold text-ink-soft">No PO on the GRN or dispatch</span>}
                  <span className="ml-2 text-[11px] text-ink-faint">{g.rows.length} invoice{g.rows.length === 1 ? '' : 's'} in period</span>
                </td>
                <td className={`${td} whitespace-nowrap ${g.channel ? '' : 'text-warn'}`}>{channelLabel(g.channel)}</td>
                <td className={`${td} max-w-[14rem] truncate`} title={g.clientName ?? g.clientGstin}>{g.customer}</td>
                <td className={`${tdNum} font-semibold`}>{inr(g.ordered)}</td>
                <td className={`${tdNum} font-semibold`}>{g.anyInvoice ? inr(g.invoiced) : '—'}</td>
                <td className={`${tdNum} font-semibold`}>{g.anyGrn ? inr(g.grn) : '—'}</td>
                <td className={`${tdNum} font-semibold ${g.variance ? 'text-bad' : ''}`}>{g.anyVar ? inr(g.variance) : '—'}</td>
                <td className={tdNum}><FillRing pct={g.fill == null ? null : g.fill * 100} label={g.fill == null ? '—' : `${Math.round(g.fill * 100)}%`} /></td>
                <td className={`${td} whitespace-nowrap text-xs`}>
                  {g.grnToDate != null && g.ordered
                    ? <span title="Every GRN filed against this PO, in any period">GRNed to date <b>{inr(g.grnToDate)}</b> · {Math.round((g.grnToDate / g.ordered) * 100)}%</span>
                    : null}
                </td>
              </tr>
              {g.rows.map(r => (
              <Fragment key={r.rowId}>
              <tr>
                {/* Indented under its PO header: own padding (not `td`'s px-3) so the indent can't lose a class-order fight. */}
                <td className="pl-8 pr-3 py-2 text-sm border-t border-line whitespace-nowrap" title={dateHint[r.dateSource]}>
                  {fmtDay(r.date)}
                  {r.dateSource !== 'invoice' && <span className="ml-1 text-[10px] text-ink-faint">{r.dateSource === 'grn' ? 'GRN date' : 'dispatch'}</span>}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.invoiceNo
                    ? <span className="font-medium">{r.invoiceNo}</span>
                    : <span className="text-ink-faint italic">pending</span>}
                  {r.invoiceNoSource === 'grn' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number read off the client's GRN copy">from GRN</span>}
                  {r.invoiceNoSource === 'credit_note' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number entered on the Credit Notes screen">from credit note</span>}
                </td>
                {/* PO, channel, customer and Ordered live on the group header above. */}
                <td className={td} colSpan={3}></td>
                <td className={td}></td>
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
                <td className={td}></td>
                <td className={`${td} whitespace-nowrap`}>
                  <span title={statusBadge[r.status].title}><Badge tone={statusBadge[r.status].tone}>{statusBadge[r.status].label}</Badge></span>
                  {r.matchedByQty && <span className="ml-1.5 text-[10px] text-ink-faint" title="Pinned to this invoice by quantities — the GRN copy had no readable invoice number">by qty</span>}
                  {r.amountMismatch && <span className="ml-1.5 text-[10px] font-bold text-warn" title="A line's printed total doesn't match qty × rate + GST. The printed total is counted; check the GRN for a misread digit.">check</span>}
                  {r.unpricedLines > 0 && <span className="ml-1.5 text-[10px] font-bold text-warn" title="Lines with no rate on the GRN or the PO — counted as ₹0">{r.unpricedLines} unpriced</span>}
                  {r.pin && <button type="button" onClick={() => setOpenPin(p => p === r.rowId ? null : r.rowId)} className="ml-1.5 text-[11px] text-accent hover:underline">match dispatch</button>}
                </td>
              </tr>
              {r.pin && openPin === r.rowId && (
                <tr><td colSpan={11} className="px-3 pb-3 border-t border-line bg-surface-alt/50">
                  <PinCard row={r} pin={r.pin} onDone={() => { setOpenPin(null); load() }} />
                </td></tr>
              )}
              </Fragment>
              ))}
              </Fragment>
            ))}
            {loaded && !filtered.length && (
              <tr><td colSpan={11} className={`${td} text-center text-ink-faint py-6`}>No invoices match.</td></tr>
            )}
          </tbody>
          {filtered.length > 0 && (
            <tfoot><tr className="font-bold">
              <td className={td} colSpan={5}>Total ({groups.length} PO{groups.length === 1 ? '' : 's'}, {filtered.length} invoice{filtered.length === 1 ? '' : 's'})</td>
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
