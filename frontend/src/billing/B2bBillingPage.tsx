import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import Card from '../ui/Card'
import Badge, { type BadgeTone } from '../ui/Badge'
import SegmentedControl from '../ui/SegmentedControl'

// B2B Billing register — "how much have I billed this month". One row per invoice (dispatched challan),
// GST-inclusive, with the GRN value of the GRN copies pinned to THAT invoice (a FirstClub PO ships on
// several invoices). No charts by design. plant_manager only (routes/billing.ts).
// Spec: docs/superpowers/specs/2026-09-15-b2b-billing-register-design.md

type RowGrnStatus = 'awaiting' | 'received' | 'short' | 'excess'
interface Row {
  challanId: string; dispatchedAt: string | null
  invoiceNo: string | null; invoiceNoSource: 'dispatch' | 'grn' | 'credit_note'
  poNumbers: string[]; clientGstin: string; clientName: string | null; customer: string; channel: string | null
  invoiceValue: number; grnValue: number | null; variance: number | null
  grnStatus: RowGrnStatus; grnCount: number; matchedByQty: boolean
}
interface Candidate { challanId: string; invoiceNo: string | null; dispatchedAt: string | null; invoiceValue: number }
interface Unallocated {
  grnReceiptId: string; fileHash: string; fileUrl: string | null; uploadedAt: string
  poNumber: string; clientGstin: string; customer: string; channel: string | null
  parsedInvoiceNos: string[]; note: 'invoice_mismatch' | 'ambiguous' | 'no_dispatch' | null
  grnValue: number | null; candidates: Candidate[]
}

const CHANNELS = [
  { key: 'firstclub', label: 'FirstClub' },
  { key: 'noice', label: 'Noice' },
  { key: 'blinkit', label: 'Blinkit' },
] as const
const channelLabel = (c: string | null) => CHANNELS.find(x => x.key === c)?.label ?? 'Untagged'

type Period = 'this_month' | 'last_month' | 'custom'
type GrnFilter = 'all' | RowGrnStatus | 'pending_invoice' | 'matched_qty'
const GRN_FILTERS: { key: GrnFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'received', label: 'Received' },
  { key: 'short', label: 'Short' },
  { key: 'excess', label: 'Excess' },
  { key: 'awaiting', label: 'Awaiting GRN' },
  { key: 'pending_invoice', label: 'No invoice no.' },
  { key: 'matched_qty', label: 'Matched by qty' },
]
const grnBadge: Record<RowGrnStatus, { tone: BadgeTone; label: string }> = {
  received: { tone: 'good', label: 'received' },
  short: { tone: 'bad', label: 'short' },
  excess: { tone: 'warn', label: 'excess' },
  awaiting: { tone: 'neutral', label: 'awaiting GRN' },
}
const noteLabel: Record<NonNullable<Unallocated['note']>, string> = {
  invoice_mismatch: 'invoice no. not on any dispatch of this PO',
  ambiguous: 'could not tell which dispatch',
  no_dispatch: 'no dispatch recorded on this PO yet',
}

const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—'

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
  const [unallocated, setUnallocated] = useState<Unallocated[]>([])
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState('')
  const [period, setPeriod] = useStickyState('billing.period', 'this_month') as [Period, (v: Period) => void]
  const [customFrom, setCustomFrom] = useStickyState('billing.from')
  const [customTo, setCustomTo] = useStickyState('billing.to')
  const [channel, setChannel] = useStickyState('billing.channel')            // '' all · key · 'untagged'
  const [customer, setCustomer] = useStickyState('billing.customer')
  const [grnFilter, setGrnFilter] = useStickyState('billing.grn', 'all') as [GrnFilter, (v: GrnFilter) => void]
  const [poQ, setPoQ] = useStickyState('billing.po')
  const [invQ, setInvQ] = useStickyState('billing.inv')

  const range = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo])

  const load = useCallback(async () => {
    if (!range) return
    setErr('')
    try {
      const r = await apiGet<{ rows: Row[]; unallocated: Unallocated[] }>(`/billing/register?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`)
      setRows(r.rows); setUnallocated(r.unallocated)
    } catch { setErr('Could not load the billing register.') }
    finally { setLoaded(true) }
  }, [range])
  useEffect(() => { load() }, [load])

  const customers = useMemo(() => [...new Set([...rows.map(r => r.customer), ...unallocated.map(u => u.customer)])].sort(), [rows, unallocated])
  usePruneStaleFilter(customer, setCustomer, customers, loaded)

  const channelOk = (ch: string | null) => !channel || (channel === 'untagged' ? ch == null : ch === channel)
  // Every filter except channel — the per-channel split below uses this so it stays visible under a channel filter.
  const otherOk = (cust: string, pos: string[], inv: string | null) =>
    (!customer || cust === customer) &&
    (!poQ.trim() || pos.some(p => p.toLowerCase().includes(poQ.trim().toLowerCase()))) &&
    (!invQ.trim() || (inv ?? '').toLowerCase().includes(invQ.trim().toLowerCase()))
  const grnOk = (r: Row) => grnFilter === 'all' ? true
    : grnFilter === 'pending_invoice' ? r.invoiceNo == null
    : grnFilter === 'matched_qty' ? r.matchedByQty
    : r.grnStatus === grnFilter

  const filtered = useMemo(() => rows.filter(r => channelOk(r.channel) && otherOk(r.customer, r.poNumbers, r.invoiceNo) && grnOk(r)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [rows, channel, customer, poQ, invQ, grnFilter])
  const filteredLoose = useMemo(() => grnFilter !== 'all' ? [] : unallocated.filter(u => channelOk(u.channel) && otherOk(u.customer, [u.poNumber], u.parsedInvoiceNos.join(' '))),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [unallocated, channel, customer, poQ, invQ, grnFilter])

  const totals = useMemo(() => {
    const sum = (xs: (number | null)[]) => xs.reduce<number>((s, x) => s + (x ?? 0), 0)
    return {
      billed: sum(filtered.map(r => r.invoiceValue)),
      invoices: filtered.length,
      pendingInvoiceNo: filtered.filter(r => r.invoiceNo == null).length,
      grn: sum(filtered.map(r => r.grnValue)),
      awaiting: sum(filtered.filter(r => r.grnStatus === 'awaiting').map(r => r.invoiceValue)),
      variance: sum(filtered.map(r => r.variance)),
      unallocatedGrn: sum(filteredLoose.map(u => u.grnValue)),
    }
  }, [filtered, filteredLoose])
  // Per-channel billed split ignores the channel filter on purpose: the whole picture stays one glance away.
  const byChannel = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of rows) {
      if (!otherOk(r.customer, r.poNumbers, r.invoiceNo) || !grnOk(r)) continue
      const k = r.channel ?? 'untagged'
      m.set(k, (m.get(k) ?? 0) + r.invoiceValue)
    }
    return [...CHANNELS.map(c => ({ key: c.key as string, label: c.label })), { key: 'untagged', label: 'Untagged' }]
      .map(c => ({ ...c, value: m.get(c.key) ?? 0 }))
      .filter(c => c.key !== 'untagged' || c.value > 0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, customer, poQ, invQ, grnFilter])

  const exportCsv = () => downloadCsv(`b2b-billing-${csvStamp()}.csv`, toCsv(filtered, [
    { header: 'Invoice date', value: r => r.dispatchedAt ? new Date(r.dispatchedAt).toLocaleDateString('en-IN') : '' },
    { header: 'Invoice no', value: r => r.invoiceNo ?? 'PENDING' },
    { header: 'Invoice no source', value: r => r.invoiceNoSource },
    { header: 'PO no', value: r => r.poNumbers.join(' / ') },
    { header: 'Channel', value: r => channelLabel(r.channel) },
    { header: 'Customer', value: r => r.customer },
    { header: 'Client GSTIN', value: r => r.clientGstin },
    { header: 'Invoice value (incl GST)', value: r => r.invoiceValue },
    { header: 'GRN value', value: r => r.grnValue },
    { header: 'Variance', value: r => r.variance },
    { header: 'GRN status', value: r => grnBadge[r.grnStatus].label + (r.matchedByQty ? ' (matched by qty)' : '') },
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
        Every invoice dispatched in the period, GST-inclusive, with the GRN value the client acknowledged against <b className="text-ink-soft">that</b> invoice.
        A dispatch without an invoice number still counts — it shows <i>pending</i> until the number is read off the GRN.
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
        <SegmentedControl options={GRN_FILTERS.map(g => ({ value: g.key, label: g.label }))} value={grnFilter} onChange={setGrnFilter} />
      </Card>

      {/* Totals — follow the filters */}
      <Card className="p-3 mb-3 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
          <span><span className="text-ink-faint text-xs">Billed (incl GST) </span><b className="font-display text-lg tabular-nums">{inr(totals.billed)}</b></span>
          <span className="text-ink-soft text-xs">{totals.invoices} invoices{totals.pendingInvoiceNo ? ` · ${totals.pendingInvoiceNo} pending invoice no.` : ''}</span>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-1 mt-1 text-xs text-ink-soft tabular-nums">
          <span>GRN received <b className="text-ink">{inr(totals.grn)}</b></span>
          <span>Awaiting GRN <b className="text-ink">{inr(totals.awaiting)}</b></span>
          <span>Variance <b className="text-ink">{inr(totals.variance)}</b></span>
          {totals.unallocatedGrn > 0 && <span>Unallocated GRN <b className="text-warn">{inr(totals.unallocatedGrn)}</b></span>}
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
            <th className={th}>Date</th><th className={th}>Invoice no.</th><th className={th}>PO no.</th>
            <th className={th}>Channel</th><th className={th}>Customer</th>
            <th className={thNum}>Invoice ₹</th><th className={thNum}>GRN ₹</th><th className={thNum}>Var ₹</th><th className={th}>GRN</th>
          </tr></thead>
          <tbody>
            {filtered.map(r => (
              <tr key={r.challanId}>
                <td className={`${td} whitespace-nowrap`}>{fmtDate(r.dispatchedAt)}</td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.invoiceNo
                    ? <span className="font-medium">{r.invoiceNo}</span>
                    : <span className="text-ink-faint italic">pending</span>}
                  {r.invoiceNoSource === 'grn' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number read off the client's GRN copy">from GRN</span>}
                  {r.invoiceNoSource === 'credit_note' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number entered on the Credit Notes screen">from credit note</span>}
                </td>
                <td className={`${td} whitespace-nowrap`}>{r.poNumbers.join(', ') || '—'}</td>
                <td className={`${td} whitespace-nowrap ${r.channel ? '' : 'text-warn'}`}>{channelLabel(r.channel)}</td>
                <td className={`${td} max-w-[14rem] truncate`} title={r.clientName ?? r.clientGstin}>{r.customer}</td>
                <td className={tdNum}>{inr(r.invoiceValue)}</td>
                <td className={tdNum}>{inr(r.grnValue)}</td>
                <td className={`${tdNum} ${r.variance ? 'text-bad' : ''}`}>{r.variance == null ? '—' : inr(r.variance)}</td>
                <td className={`${td} whitespace-nowrap`}>
                  <Badge tone={grnBadge[r.grnStatus].tone}>{grnBadge[r.grnStatus].label}</Badge>
                  {r.matchedByQty && <span className="ml-1.5 text-[10px] text-ink-faint" title="Pinned to this invoice by quantities — the GRN copy had no readable invoice number">by qty</span>}
                </td>
              </tr>
            ))}
            {loaded && !filtered.length && (
              <tr><td colSpan={9} className={`${td} text-center text-ink-faint py-6`}>No invoices match.</td></tr>
            )}
          </tbody>
          {filtered.length > 0 && (
            <tfoot><tr className="font-bold">
              <td className={td} colSpan={5}>Total ({filtered.length})</td>
              <td className={tdNum}>{inr(totals.billed)}</td>
              <td className={tdNum}>{inr(totals.grn)}</td>
              <td className={tdNum}>{inr(totals.variance)}</td>
              <td className={td}></td>
            </tr></tfoot>
          )}
        </table>
      </Card>

      {filteredLoose.length > 0 && (
        <div className="mt-5">
          <h2 className="font-display font-bold mb-1">GRNs not matched to an invoice <span className="text-ink-faint font-normal text-sm">({filteredLoose.length})</span></h2>
          <p className="text-xs text-ink-faint mb-2">Counted in GRN totals, not in Billed. Pick the dispatch each one belongs to. Nothing is changed until you confirm.</p>
          <div className="space-y-2">
            {filteredLoose.map(u => <UnallocatedCard key={`${u.grnReceiptId}|${u.fileHash}`} u={u} onDone={load} />)}
          </div>
        </div>
      )}
    </div>
  )
}

function UnallocatedCard({ u, onDone }: { u: Unallocated; onDone: () => void }) {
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
    <Card className="p-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <b className="font-display">{u.poNumber}</b>
        <span className="text-ink-soft">{u.customer} · {channelLabel(u.channel)}</span>
        <span className="text-ink-soft">GRN cites invoice <b className="text-ink">{u.parsedInvoiceNos.join(', ') || '—'}</b></span>
        <span className="tabular-nums">GRN {inr(u.grnValue)}</span>
        <span className="text-ink-faint text-xs">filed {fmtDate(u.uploadedAt)}</span>
        {u.note && <Badge tone={u.note === 'invoice_mismatch' ? 'bad' : 'warn'}>{noteLabel[u.note]}</Badge>}
        {u.fileUrl && <a href={u.fileUrl} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">open GRN</a>}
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
    </Card>
  )
}
