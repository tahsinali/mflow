import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost, apiPostLong, apiGetBlob } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { Link } from 'react-router-dom'
import { uploadGrnPdf, uploadPhoto } from '../photos/uploadPhoto'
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

// Stored file links are only ever opened when they are https — a stored javascript:/data: URL never becomes a live href.
const httpsOnly = (u: string | null | undefined) => (u && /^https:\/\//i.test(u) ? u : undefined)
type RowStatus = 'received' | 'short' | 'excess' | 'awaiting' | 'no_dispatch' | 'no_po'
interface Candidate { challanId: string; invoiceNo: string | null; dispatchedAt: string | null; invoiceValue: number }
interface Pin { grnReceiptId: string; fileHash: string; parsedInvoiceNos: string[]; candidates: Candidate[] }
interface Row {
  rowId: string; date: string | null; dateSource: 'invoice' | 'grn' | 'dispatch'
  invoiceNo: string | null; invoiceNoSource: 'dispatch' | 'grn' | 'credit_note' | 'sheet'
  poNumbers: string[]; clientGstin: string; clientName: string | null; customer: string; channel: string | null
  orderedValue: number | null; orderedPos: { poNumber: string; value: number }[]
  invoiceValue: number | null; grnValue: number | null; variance: number | null; grnUnits: number | null
  status: RowStatus; unpricedLines: number; amountMismatch: boolean
  // importedInvoiceIds: invoices made outside MFlow (the old sheet). dispatchDate: MFlow's dispatch, else the sheet's
  // dispatch date — or the invoice date when the sheet gave none (dispatchDateAssumed).
  importedInvoiceIds: string[]; dispatchInMflow: boolean; dispatchDate: string | null; dispatchDateAssumed: boolean
  // dispatchTime: when MFlow raised the invoice (Nov 2026 on, not back-dated). correctedAt: when it was last corrected.
  dispatchTime: string | null; correctedAt: string | null
  // dispatchedUnder: the PO's GRN-recorded dispatch carries another of its invoice numbers (FirstClub) — shipped, not on this row.
  dispatchedUnder?: string[]
  // grnDocs[].value: that GRN's lines on THIS row. importedInvoices: the sheet invoice(s) behind it.
  challanIds: string[]; invoiceIds: string[]; grnDocs: { id: string; fileUrl: string | null; fileRemoved: boolean; grnNumber: string | null; value: number; source: string | null; uploadedAt: string | null }[]
  importedInvoices: { id: string; invoiceNo: string; total: number; source: 'sheet' | 'pdf'; fileUrl: string | null }[]
  matchedByQty: boolean; pin: Pin | null
  // What the client paid (B2B payments spec): null when the row has no invoice behind it. Expected = what it pays on
  // (invoice for Noice, GRN for Eternal/Firstclub) − 0.1% TDS − credit notes; remaining = expected − paid.
  payment?: Pay | null
  // Debit notes the client sent against this invoice and the credit notes we issued (Credit Notes page).
  // noteState is the furthest any of them has got.
  notes?: RowNote[]; noteState?: NoteState
}
type NoteStatus = 'parked' | 'awaiting_confirmation' | 'confirmed' | 'exported' | 'rejected'
interface RowNote {
  id: string; status: NoteStatus; via: 'invoice' | 'po'
  debitNoteNo: string | null; debitNoteDate: string | null; amount: number | null
  creditNoteNo: string | null; creditNoteDate: string | null
}
type NoteState = 'credit_note' | 'awaiting' | 'parked' | 'dismissed' | 'none'
const noteBadge: Record<Exclude<NoteState, 'none'>, { tone: BadgeTone; label: string }> = {
  credit_note: { tone: 'good', label: 'CN issued' },
  awaiting: { tone: 'warn', label: 'DN to confirm' },
  parked: { tone: 'warn', label: 'DN parked' },
  dismissed: { tone: 'neutral', label: 'DN dismissed' },
}
const NOTE_STATUS_LABEL: Record<NoteStatus, string> = {
  parked: 'parked — could not be read', awaiting_confirmation: 'received, waiting for you to confirm',
  confirmed: 'credit note issued', exported: 'credit note issued and exported', rejected: 'dismissed',
}
const noteTitle = (r: Row) => (r.notes ?? []).map(n => [
  `Debit note ${n.debitNoteNo ?? '(unread)'}${n.debitNoteDate ? ` of ${n.debitNoteDate}` : ''}${n.amount != null ? ` · ${inr(n.amount)}` : ''}: ${NOTE_STATUS_LABEL[n.status]}`,
  n.creditNoteNo ? `Credit note ${n.creditNoteNo}${n.creditNoteDate ? ` of ${n.creditNoteDate}` : ''}` : '',
  n.via === 'po' ? '(matched by PO — it names no invoice, so it shows on every invoice of that PO)' : '',
].filter(Boolean).join('\n')).join('\n\n')
// A GRN shortfall on a client that pays on INVOICE value comes back as a debit note we answer with a credit note.
// Clients paying on GRN value (Eternal, Firstclub) simply pay less — no debit note is expected.
const awaitsDebitNote = (r: Row) => r.status === 'short' && r.payment?.basis === 'invoice' && (r.noteState ?? 'none') === 'none'
type PayStatus = 'unpaid' | 'overdue' | 'part_paid' | 'short' | 'paid'
interface Pay {
  basis: 'invoice' | 'grn'; basisValue: number; tds: number; creditNotes: number; grnShort: number; expected: number
  paid: number; remaining: number; status: PayStatus; paidOn: string | null; dueDate: string | null
  paidOnGrn?: boolean   // paid as GRN − TDS while the invoice was higher: paid in full, a debit note squares the rest
  payments: { id: string; utr: string | null; paidOn: string | null; amount: number; source: string }[]
}
const payBadge: Record<PayStatus, { tone: BadgeTone; label: string; title: string }> = {
  paid: { tone: 'good', label: 'paid', title: 'Paid in full — what came in matches what the client should pay (after TDS and credit notes)' },
  short: { tone: 'bad', label: 'paid short', title: 'Paid, but less than expected and nothing on file explains the difference — chase it' },
  part_paid: { tone: 'warn', label: 'part-paid', title: 'Some of it has been paid; more is expected' },
  overdue: { tone: 'bad', label: 'overdue', title: 'Nothing paid and past its due date' },
  unpaid: { tone: 'neutral', label: 'unpaid', title: 'Nothing paid yet' },
}
const PAY_FILTERS: { key: '' | PayStatus | 'owed'; label: string }[] = [
  { key: '', label: 'All' }, { key: 'owed', label: 'Not fully paid' }, { key: 'overdue', label: 'Overdue' },
  { key: 'part_paid', label: 'Part-paid' }, { key: 'short', label: 'Paid short' }, { key: 'paid', label: 'Paid' },
]
const payTitle = (p: Pay) => [
  `Pays on ${p.basis === 'grn' ? 'GRN value' : 'invoice value'} ${inr(p.basisValue)}`,
  `− TDS ${inr(p.tds)}`,
  p.creditNotes ? `− credit notes ${inr(p.creditNotes)}` : '',
  `= expected ${inr(p.expected)}`,
  p.grnShort ? `(GRN short ${inr(p.grnShort)} is not paid — no debit note needed)` : '',
  ...p.payments.map(x => `${x.paidOn ?? '—'} · ${inr(x.amount)} · UTR ${x.utr ?? '—'}`),
  p.paidOnGrn ? `Paid on the GRN value less TDS: paid in full. The invoice was ${inr(p.remaining)} higher, which a debit note squares` : '',
  !p.paidOnGrn && p.paid && Math.abs(p.remaining) > 2 ? `${p.remaining > 0 ? 'Still owed / unexplained' : 'Overpaid'} ${inr(Math.abs(p.remaining))}` : '',
].filter(Boolean).join('\n')
// Per PO, lifetime. receivedUnits null = no GRN yet, so no fill rate (not 0%). dispatches: every dispatch, any period, oldest first.
interface PoTotal { ordered: number; grnToDate: number; fillRate: number | null; orderedUnits: number; receivedUnits: number | null; dispatches: { challanId: string; dispatchedAt: string }[] }
interface Undated {
  grnDocId: string; lineIdx: number; fileUrl: string | null; grnNumber: string | null; uploadedAt: string
  clientGstin: string; customer: string; channel: string | null
  invoiceNo: string | null; clientSku: string; qty: number; value: number | null
}
// One undated GRN (pre-fix Hyperpure/Blinkit Excel emails carry no date or invoice no.): its PO and the invoice rows on
// that PO it could belong to — attaching dates it by that invoice; Set date keeps it its own row.
interface InvoiceTarget { kind: 'challan' | 'imported'; ids: string[]; invoiceNo: string | null; date: string | null; value: number | null; hasGrn: boolean }
interface UndatedGrn {
  grnDocId: string; fileHash: string; fileUrl: string | null; grnNumber: string | null; uploadedAt: string; source: string | null
  clientGstin: string; customer: string; channel: string | null; poNumber: string | null
  lines: number; units: number; value: number; invoiceNos: string[]; targets: InvoiceTarget[]
}

const CHANNELS = [
  { key: 'firstclub', label: 'FirstClub' },
  { key: 'noice', label: 'Noice' },
  { key: 'blinkit', label: 'Blinkit' },
] as const
const channelLabel = (c: string | null) => CHANNELS.find(x => x.key === c)?.label ?? 'Untagged'

type Period = 'this_month' | 'last_month' | 'custom'
type StatusFilter = 'all' | RowStatus | 'no_grn_dispatch' | 'check' | 'short_no_dn'
const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'received', label: 'Received' },
  { key: 'short', label: 'Short' },
  { key: 'short_no_dn', label: 'Short, no debit note' },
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
  invoice: 'Invoice date',
  grn: 'No invoice or dispatch on record, so dated by the GRN date',
  dispatch: 'Dated by the dispatch (no invoice date on record)',
}

// GET /billing/invoice-hsn — one MFlow invoice's lines summed per HSN × GST rate.
type HsnRow = {
  invoiceId: string; invoiceNo: string; invoiceDate: string; poNumber: string | null; customer: string | null; clientGstin: string | null
  placeOfSupply: string | null; gstMode: 'intra' | 'inter'; hsn: string | null; gstRate: number; quantity: number
  taxable: number; cgst: number; sgst: number; igst: number; tax: number; total: number
}
type HsnLine = Omit<HsnRow, 'invoiceId' | 'gstMode' | 'gstRate' | 'quantity' | 'taxable' | 'cgst' | 'sgst' | 'igst' | 'tax' | 'total'> & {
  gstMode: 'intra' | 'inter' | null; gstRate: number | null; quantity: number | null; taxable: number | null
  cgst: number | null; sgst: number | null; igst: number | null; tax: number | null; total: number | null; channel: string; source: string
}

// Sheet-imported invoices carry only a total. For a client that buys ONE product at one HSN and rate, the HSN export
// works the split out from that total (Shobhit, 2026-11-05: NOICE is all Sharbati Atta, intra-state Karnataka).
const SHEET_SINGLE_HSN: Record<string, { hsn: string; gstRate: number; gstMode: 'intra' | 'inter' }> = {
  noice: { hsn: '11010000', gstRate: 5, gstMode: 'intra' },
}
const round2 = (n: number) => Math.round(n * 100) / 100
// Every Mill Story product is taxed at 5% (Shobhit, 2026-11-10), so a sheet invoice's total splits at that rate even
// with no HSN. Intra-state when the buyer's GSTIN is Karnataka's (29), as Mill Story's is.
const MILL_STORY_GST_RATE = 5
const SELLER_STATE = '29'

const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
// 12-hour clock in IST, e.g. "4:15 pm".
const fmtTime = (s: string) => new Date(s).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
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
  const { user } = useAuth()
  // The accountant and the CA's auditor login view the register; only the plant manager changes it.
  const canEdit = !!user?.roles.includes('plant_manager') && !user.readOnly
  const [rows, setRows] = useState<Row[]>([])
  const [undated, setUndated] = useState<Undated[]>([])
  const [undatedGrns, setUndatedGrns] = useState<UndatedGrn[]>([])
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
  const [payQ, setPayQ] = useStickyState('billing.pay')    // '' all · 'owed' · a payment status
  const [openPin, setOpenPin] = useState<string | null>(null)
  const [openUpload, setOpenUpload] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [openRemove, setOpenRemove] = useState<string | null>(null)
  const [removed, setRemoved] = useState<RemovedItem[]>([])

  const range = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo])

  const load = useCallback(async () => {
    if (!range) return
    setErr('')
    try {
      const r = await apiGet<{ rows: Row[]; undated: Undated[]; undatedGrns?: UndatedGrn[]; poTotals?: Record<string, PoTotal> }>(`/billing/register?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`)
      setRows(r.rows); setUndated(r.undated); setUndatedGrns(r.undatedGrns ?? []); setPoTotals(r.poTotals ?? {})
      apiGet<{ items: RemovedItem[] }>('/billing/removed').then(x => setRemoved(x.items)).catch(() => {})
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
    (!payQ || (payQ === 'owed' ? !!r.payment && r.payment.status !== 'paid' : r.payment?.status === payQ)) &&
    (statusFilter === 'all' ? true
      : statusFilter === 'no_grn_dispatch' ? r.status === 'no_dispatch' || r.status === 'no_po'
      : statusFilter === 'check' ? r.amountMismatch || r.unpricedLines > 0
      : statusFilter === 'short_no_dn' ? awaitsDebitNote(r)
      : r.status === statusFilter)

  const filtered = useMemo(() => rows.filter(r => channelOk(r.channel) && otherOk(r)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [rows, channel, customer, poQ, invQ, payQ, statusFilter])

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
      paid: sum(filtered.map(r => r.payment?.paid ?? null)),
      tds: sum(filtered.filter(r => r.payment && r.payment.paid > 0).map(r => r.payment!.tds)),
      owed: sum(filtered.filter(r => r.payment && r.payment.status !== 'paid' && r.payment.status !== 'short').map(r => r.payment!.remaining)),
      unexplained: sum(filtered.filter(r => r.payment?.status === 'short').map(r => r.payment!.remaining)),
      overdue: filtered.filter(r => r.payment?.status === 'overdue').length,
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
  }, [rows, customer, poQ, invQ, payQ, statusFilter])
  const undatedGrnsShown = useMemo(() => undatedGrns.filter(u => channelOk(u.channel) && (!customer || u.customer === customer)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [undatedGrns, channel, customer])
  const undatedShown = useMemo(() => undated.filter(u => channelOk(u.channel) && (!customer || u.customer === customer)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [undated, channel, customer])

  // One line per MFlow invoice × HSN × GST rate, for the rows on screen. Sheet-imported invoices carry no line
  // detail, so each gets one line with its total and no HSN — kept rather than dropped so the file still adds
  // up to the register.
  const [hsnBusy, setHsnBusy] = useState(false)
  const exportHsn = async () => {
    setHsnBusy(true)
    try {
      const ids = [...new Set(filtered.flatMap(r => r.invoiceIds))]
      const hsnRows: HsnRow[] = []
      for (let i = 0; i < ids.length; i += 150) {
        hsnRows.push(...(await apiGet<{ rows: HsnRow[] }>(`/billing/invoice-hsn?ids=${ids.slice(i, i + 150).join(',')}`)).rows)
      }
      const byInvoice = new Map(filtered.flatMap(r => r.invoiceIds.map(id => [id, r] as const)))
      const lines: HsnLine[] = hsnRows.map(h => {
        const r = byInvoice.get(h.invoiceId)
        return { ...h, channel: r ? channelLabel(r.channel) : '', source: 'MFlow' }
      })
      const sheetRows = filtered.filter(x => !x.invoiceIds.length)
      const impIds = [...new Set(sheetRows.flatMap(r => r.importedInvoices.map(im => im.id)))]
      const qty: Record<string, { quantity: number; from: 'dispatch' | 'grn' }> = {}
      for (let i = 0; i < impIds.length; i += 150) {
        Object.assign(qty, (await apiGet<{ quantities: typeof qty }>(`/billing/sheet-invoice-qty?ids=${impIds.slice(i, i + 150).join(',')}`)).quantities)
      }
      for (const r of sheetRows) {
        const imps: { id?: string; invoiceNo: string; total: number }[] = r.importedInvoices.length ? r.importedInvoices : [{ invoiceNo: r.invoiceNo ?? 'PENDING', total: r.invoiceValue ?? 0 }]
        const one = r.importedInvoices.length && r.channel ? SHEET_SINGLE_HSN[r.channel] : undefined
        const gstMode: 'intra' | 'inter' = one?.gstMode ?? (String(r.clientGstin ?? '').startsWith(SELLER_STATE) ? 'intra' : 'inter')
        const gstRate = one?.gstRate ?? MILL_STORY_GST_RATE
        for (const im of imps) {
          const q = im.id ? qty[im.id] : undefined
          const qtyNote = q ? `; quantity from ${q.from === 'dispatch' ? 'the MFlow dispatch' : 'the GRN (units received)'}` : '; quantity not on record'
          const base = {
            invoiceDate: r.date ?? '', invoiceNo: im.invoiceNo, poNumber: r.poNumbers.join(' / '), customer: r.customer, clientGstin: r.clientGstin,
            channel: channelLabel(r.channel), placeOfSupply: null, quantity: q?.quantity ?? null, total: im.total || null,
            hsn: one?.hsn ?? null, gstMode, gstRate,
          }
          const what = !r.importedInvoices.length ? 'no invoice in MFlow'
            : one ? 'invoice sheet — HSN and tax worked out from the total (single-product client)'
            : 'invoice sheet — no line detail, so no HSN; tax worked out from the total at 5%'
          if (im.total) {
            const taxable = round2(im.total / (1 + gstRate / 100))
            const tax = round2(im.total - taxable)
            const cgst = gstMode === 'intra' ? round2(tax / 2) : 0
            lines.push({ ...base, taxable, tax, cgst, sgst: gstMode === 'intra' ? round2(tax - cgst) : 0, igst: gstMode === 'inter' ? tax : 0,
              source: what + qtyNote })
          } else lines.push({ ...base, taxable: null, cgst: null, sgst: null, igst: null, tax: null, source: what + qtyNote })
        }
      }
      lines.sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.invoiceNo.localeCompare(b.invoiceNo))
      downloadCsv(`b2b-billing-hsn-${csvStamp()}.csv`, toCsv(lines, [
        { header: 'Invoice date', value: l => l.invoiceDate },
        { header: 'Invoice no', value: l => l.invoiceNo },
        { header: 'PO no', value: l => l.poNumber ?? '' },
        { header: 'Channel', value: l => l.channel },
        { header: 'Customer', value: l => l.customer ?? '' },
        { header: 'Client GSTIN', value: l => l.clientGstin ?? '' },
        { header: 'Place of supply', value: l => l.placeOfSupply ?? '' },
        { header: 'HSN', value: l => l.hsn ?? '' },
        { header: 'GST rate %', value: l => l.gstRate },
        { header: 'Quantity (units)', value: l => l.quantity },
        { header: 'Taxable value', value: l => l.taxable },
        { header: 'CGST', value: l => l.cgst },
        { header: 'SGST', value: l => l.sgst },
        { header: 'IGST', value: l => l.igst },
        { header: 'Total tax', value: l => l.tax },
        { header: 'Value incl GST', value: l => l.total },
        { header: 'Source', value: l => l.source },
      ]))
    } catch { window.alert('Could not build the HSN export — refresh and try again.') }
    finally { setHsnBusy(false) }
  }

  const exportCsv = () => downloadCsv(`b2b-billing-${csvStamp()}.csv`, toCsv(filtered, [
    { header: 'Invoice date', value: r => r.date ?? '' },
    { header: 'Dated by', value: r => r.dateSource },
    { header: 'Dispatch date', value: r => r.dispatchDate ?? '' },
    { header: 'Dispatch date assumed (invoice date)', value: r => r.dispatchDateAssumed ? 'yes' : '' },
    { header: 'Dispatch time', value: r => r.dispatchTime ? fmtTime(r.dispatchTime) : '' },
    { header: 'Corrected at', value: r => r.correctedAt ? `${r.correctedAt.slice(0, 10)} ${fmtTime(r.correctedAt)}` : '' },
    { header: 'Invoice from', value: r => r.invoiceNoSource === 'sheet' ? 'invoice sheet' : r.challanIds.length ? 'MFlow' : '' },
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
    { header: 'Client pays on', value: r => r.payment?.basis ?? '' },
    { header: 'TDS (0.1%)', value: r => r.payment?.tds ?? null },
    { header: 'Credit notes', value: r => r.payment?.creditNotes ?? null },
    { header: 'Debit / credit note', value: r => r.noteState && r.noteState !== 'none' ? noteBadge[r.noteState].label : awaitsDebitNote(r) ? 'no debit note' : '' },
    { header: 'Debit note no', value: r => (r.notes ?? []).map(n => n.debitNoteNo).filter(Boolean).join(' / ') },
    { header: 'Credit note no', value: r => (r.notes ?? []).map(n => n.creditNoteNo).filter(Boolean).join(' / ') },
    { header: 'Expected payment', value: r => r.payment?.expected ?? null },
    { header: 'Paid', value: r => r.payment?.paid ?? null },
    { header: 'Paid on', value: r => r.payment?.paidOn ?? '' },
    { header: 'Still owed / unexplained', value: r => r.payment && r.payment.paid > 0 ? r.payment.remaining : r.payment?.expected ?? null },
    { header: 'Payment status', value: r => r.payment ? payBadge[r.payment.status].label : '' },
    { header: 'UTRs', value: r => (r.payment?.payments ?? []).map(x => x.utr).filter(Boolean).join(' / ') },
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
          <span className="ml-auto flex items-center gap-2">
            {canEdit && <button type="button" onClick={() => setShowImport(v => !v)} className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt"
              title="Bring in invoices made outside MFlow — the old Google Sheet (.xlsx) or individual invoice PDFs — so their GRNs and money owed line up">Import invoices</button>}
            <CsvButton onClick={exportCsv} label="Export CSV" disabled={!filtered.length} />
            <CsvButton onClick={exportHsn} label={hsnBusy ? 'Exporting…' : 'Export by HSN'} disabled={!filtered.length || hsnBusy} />
          </span>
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
          <label className="flex items-center gap-1 text-xs text-ink-faint">Payment
            <select value={payQ} onChange={e => setPayQ(e.target.value)} className={ctl}>
              {PAY_FILTERS.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
            </select>
          </label>
        </div>
        <SegmentedControl options={STATUS_FILTERS.map(g => ({ value: g.key, label: g.label }))} value={statusFilter} onChange={setStatusFilter} />
      </Card>

      {showImport && <ImportInvoicesCard onDone={() => { setShowImport(false); load() }} onCancel={() => setShowImport(false)} />}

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
        <div className="flex flex-wrap gap-x-6 gap-y-1 mt-1 text-xs text-ink-soft tabular-nums">
          <span>Paid <b className="text-ink">{inr(totals.paid)}</b></span>
          <span title="0.1% of taxable value, withheld by the client on the paid invoices — claim it against Form 26AS">TDS withheld {inr(totals.tds)}</span>
          <span>Still owed <b className="text-ink">{inr(totals.owed)}</b>{totals.overdue > 0 && <span className="text-bad"> ({totals.overdue} overdue)</span>}</span>
          {totals.unexplained > 0 && <span className="text-bad" title="Paid, but short by more than TDS, credit notes and GRN shortfall explain">Unexplained short-payment <b>{inr(totals.unexplained)}</b></span>}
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
            <th className={th}>Channel</th>
            <th className={thNum} title="Full ordered value of the invoice's PO, incl GST — repeats on each invoice of the PO; the total counts each PO once">Ordered ₹</th><th className={thNum}>Invoice ₹</th><th className={thNum}>GRN ₹</th><th className={thNum}>Var ₹</th>
            <th className={thNum} title="Units this invoice's GRN acknowledges ÷ units ordered on its PO. A PO's invoices add up to its fill — filter by PO no. to see the PO summary">Fill %</th>
            <th className={th}>Status</th>
            <th className={thNum} title="Confirmed payments against this invoice (Payments screen). Hover for the arithmetic">Paid ₹</th>
            <th className={th}>Payment</th>
          </tr></thead>
          <tbody>
            {poSummaries.map(g => (
              <tr key={`po:${g.po}`} className="bg-surface-alt">
                <td className={`${td} whitespace-nowrap text-xs text-ink-soft`}>PO summary</td>
                <td className={`${td} whitespace-nowrap text-xs text-ink-faint`}>
                  {g.dispatches} dispatch{g.dispatches === 1 ? '' : 'es'}{g.outside > 0 && <span title="Dispatches of this PO dated outside the selected period"> ({g.outside} outside this period)</span>}
                </td>
                <td className={`${td} whitespace-nowrap font-semibold`}>{g.po}</td>
                <td className={`${td} whitespace-nowrap ${g.channel ? '' : 'text-warn'}`} title={g.clientName ?? g.customer}>{channelLabel(g.channel)}</td>
                <td className={`${tdNum} font-semibold`}>{inr(g.ordered)}</td>
                <td className={`${tdNum} font-semibold`}>{inr(g.invoiced)}</td>
                <td className={`${tdNum} font-semibold`}>{g.anyGrn ? inr(g.grn) : '—'}</td>
                <td className={`${tdNum} font-semibold ${g.variance ? 'text-bad' : ''}`}>{g.anyGrn ? inr(g.variance) : '—'}</td>
                <td className={tdNum} title="Sum of the Fill % of this PO's invoices below"><FillRing pct={g.fill == null ? null : g.fill * 100} label={g.fill == null ? '—' : `${Math.round(g.fill * 100)}%`} /></td>
                <td className={`${td} whitespace-nowrap text-xs`}>
                  {g.ordered > 0 && <span title="Every GRN filed against this PO, in any period">GRNed to date <b>{inr(g.grnToDate)}</b> · {Math.round((g.grnToDate / g.ordered) * 100)}%</span>}
                </td>
                <td className={td} /><td className={td} />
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
                  {r.dispatchDate && r.dateSource !== 'dispatch' && (
                    <span className={`block text-[10px] ${r.dispatchDateAssumed ? 'text-warn' : 'text-ink-faint'}`}
                      title={r.dispatchDateAssumed ? 'The invoice sheet has no dispatch date for this invoice, so this is the invoice date. Add a "Dispatch date" column to the sheet and re-import to correct it.' : 'Dispatch date'}>
                      dispatched {fmtDay(r.dispatchDate)}{r.dispatchDateAssumed ? '?' : ''}
                    </span>
                  )}
                  {r.dispatchTime && (
                    <span className={`block text-[10px] ${r.correctedAt ? 'font-bold text-warn' : 'text-ink-faint'}`}
                      title={r.correctedAt
                        ? `Dispatched ${fmtTime(r.dispatchTime)}. Corrected ${fmtDate(r.correctedAt)}, ${fmtTime(r.correctedAt)}.`
                        : 'When the invoice was raised (the dispatch)'}>
                      {fmtTime(r.dispatchTime)}
                    </span>
                  )}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.invoiceNo
                    ? <span className="font-medium">{r.invoiceNo}</span>
                    : <span className="text-ink-faint italic">pending</span>}
                  {r.invoiceNoSource === 'grn' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number read off the client's GRN copy">from GRN</span>}
                  {r.invoiceNoSource === 'credit_note' && <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice number entered on the Credit Notes screen">from credit note</span>}
                  {r.invoiceNoSource === 'sheet' && (r.importedInvoices.some(i => i.source === 'pdf')
                    ? <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice made outside MFlow — imported from its PDF">from PDF</span>
                    : <span className="ml-1.5 text-[10px] font-bold uppercase text-accent" title="Invoice made in the old Google Sheet, before MFlow invoicing — imported">from sheet</span>)}
                  {r.importedInvoices.filter(i => i.fileUrl).map(i => (
                    <a key={i.id} href={httpsOnly(i.fileUrl)} target="_blank" rel="noreferrer" className="ml-1.5 text-[10px] text-accent hover:underline" title={`Open the PDF of ${i.invoiceNo}`}>PDF</a>
                  ))}
                  {seq && <span className="block text-[10px] text-ink-faint">{seq}</span>}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.poNumbers.length === 0
                    ? <span className="text-ink-faint">—</span>
                    : r.poNumbers.length === 1
                      ? r.poNumbers[0]
                      : <span title={r.poNumbers.join(', ')}>{r.poNumbers[0]} <span className="text-ink-faint">+{r.poNumbers.length - 1}</span></span>}
                </td>
                <td className={`${td} whitespace-nowrap ${r.channel ? '' : 'text-warn'}`} title={r.clientName ?? r.customer}>{channelLabel(r.channel)}</td>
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
                    <a key={g.id} href={httpsOnly(g.fileUrl)} target="_blank" rel="noreferrer" className="block text-[10px] font-normal text-accent hover:underline">{g.grnNumber ?? 'GRN'}</a>
                  ))}
                </td>
                <td className={`${tdNum} ${r.variance ? 'text-bad' : ''}`}>{r.variance == null ? '—' : inr(r.variance)}</td>
                <td className={tdNum} title="Units this invoice's GRN acknowledges ÷ units ordered on its PO">{fill == null ? '—' : `${Math.round(fill * 100)}%`}</td>
                <td className={`${td} whitespace-nowrap`}>
                  <span title={statusBadge[r.status].title}><Badge tone={statusBadge[r.status].tone}>{statusBadge[r.status].label}</Badge></span>
                  {r.noteState && r.noteState !== 'none' && (
                    <Link to="/credit-notes" className="ml-1.5" title={noteTitle(r)}><Badge tone={noteBadge[r.noteState].tone}>{noteBadge[r.noteState].label}</Badge></Link>
                  )}
                  {awaitsDebitNote(r) && <span className="ml-1.5 text-[10px] font-semibold text-warn" title="Received short, and this client pays on invoice value — the shortfall should come back as a debit note, and none has reached the Credit Notes page yet">no debit note yet</span>}
                  {r.matchedByQty && <span className="ml-1.5 text-[10px] text-ink-faint" title="Pinned to this invoice by quantities — the GRN copy had no readable invoice number">by qty</span>}
                  {r.amountMismatch && <span className="ml-1.5 text-[10px] font-bold text-warn" title="A line's printed total doesn't match qty × rate + GST. The printed total is counted; check the GRN for a misread digit.">check</span>}
                  {r.unpricedLines > 0 && <span className="ml-1.5 text-[10px] font-bold text-warn" title="Lines with no rate on the GRN or the PO — counted as ₹0">{r.unpricedLines} unpriced</span>}
                  {canEdit && r.pin && <button type="button" onClick={() => setOpenPin(p => p === r.rowId ? null : r.rowId)} className="ml-1.5 text-[11px] text-accent hover:underline">match dispatch</button>}
                  {!r.dispatchInMflow && r.importedInvoiceIds.length > 0 && <span className="ml-1.5 text-[10px] text-ink-faint" title="The goods shipped (there is an invoice, and a GRN if received) but MFlow has no dispatch record for it">dispatch not in MFlow</span>}
                  {!!r.dispatchedUnder?.length && <span className="ml-1.5 text-[10px] text-ink-faint" title="MFlow recorded this PO's dispatch from its GRNs as one dispatch, under another of the PO's invoice numbers">dispatched under {r.dispatchedUnder.join(', ')}</span>}
                  {canEdit && (r.grnDocs.length > 0 || r.importedInvoices.length > 0) && (
                    <button type="button" onClick={() => setOpenRemove(p => p === r.rowId ? null : r.rowId)}
                      className="ml-1.5 text-[11px] text-ink-faint hover:text-bad hover:underline" title="Remove a duplicate GRN or sheet invoice from this row">Remove…</button>
                  )}
                  {canEdit && (r.challanIds.length > 0 || r.importedInvoiceIds.length > 0) && (r.status === 'awaiting'
                    ? <button type="button" onClick={() => setOpenUpload(p => p === r.rowId ? null : r.rowId)}
                        className="ml-1.5 text-[11px] font-semibold text-accent hover:underline" title="The client's GRN didn't arrive by email? Upload it here and it's attached to this invoice">Upload GRN</button>
                    : r.grnDocs.length > 0 && r.grnDocs.every(g => !g.fileUrl && !g.fileRemoved) && (
                      <button type="button" onClick={() => setOpenUpload(p => p === r.rowId ? null : r.rowId)}
                        className="ml-1.5 text-[11px] text-accent hover:underline" title="This GRN came by email, so MFlow has no copy to open. Upload the file and it's kept with this invoice">Add GRN file</button>
                    ))}
                </td>
                <td className={tdNum} title={r.payment ? payTitle(r.payment) : undefined}>
                  {r.payment && r.payment.paid > 0 ? inr(r.payment.paid) : '—'}
                  {r.payment?.paidOnGrn ? <span className="block text-[10px] text-ink-faint">on GRN value</span>
                    : r.payment && r.payment.paid > 0 && Math.abs(r.payment.remaining) > 2 && (
                    <span className={`block text-[10px] ${r.payment.status === 'short' ? 'text-bad' : 'text-ink-faint'}`}>{r.payment.remaining > 0 ? `${inr(r.payment.remaining)} short` : `${inr(-r.payment.remaining)} over`}</span>
                  )}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.payment && <span title={payTitle(r.payment)}><Badge tone={payBadge[r.payment.status].tone}>{payBadge[r.payment.status].label}</Badge></span>}
                  {r.payment?.paidOn && <span className="block text-[10px] text-ink-faint">{fmtDay(r.payment.paidOn)}</span>}
                  {r.payment && r.payment.status === 'overdue' && r.payment.dueDate && <span className="block text-[10px] text-bad">due {fmtDay(r.payment.dueDate)}</span>}
                </td>
              </tr>
              {r.pin && openPin === r.rowId && (
                <tr><td colSpan={12} className="px-3 pb-3 border-t border-line bg-surface-alt/50">
                  <PinCard row={r} pin={r.pin} onDone={() => { setOpenPin(null); load() }} />
                </td></tr>
              )}
              {openUpload === r.rowId && (
                <tr><td colSpan={12} className="px-3 pb-3 border-t border-line bg-surface-alt/50">
                  <UploadGrnCard row={r} onDone={() => { setOpenUpload(null); load() }} onCancel={() => setOpenUpload(null)} />
                </td></tr>
              )}
              {openRemove === r.rowId && (
                <tr><td colSpan={12} className="px-3 pb-3 border-t border-line bg-surface-alt/50">
                  <RemoveCard row={r} onDone={() => { setOpenRemove(null); load() }} onCancel={() => setOpenRemove(null)} />
                </td></tr>
              )}
              </Fragment>
              )
            })}
            {loaded && !filtered.length && (
              <tr><td colSpan={12} className={`${td} text-center text-ink-faint py-6`}>No invoices match.</td></tr>
            )}
          </tbody>
          {filtered.length > 0 && (
            <tfoot><tr className="font-bold">
              <td className={td} colSpan={4}>Total ({filtered.length} invoice{filtered.length === 1 ? '' : 's'}, {totals.pos} PO{totals.pos === 1 ? '' : 's'})</td>
              <td className={tdNum} title="Each PO counted once">{inr(totals.ordered)}</td>
              <td className={tdNum}>{inr(totals.invoiced)}</td>
              <td className={tdNum}>{inr(totals.grn)}</td>
              <td className={tdNum}>{inr(totals.variance)}</td>
              <td className={td}></td>
              <td className={td}></td>
              <td className={tdNum}>{inr(totals.paid)}</td>
              <td className={td}></td>
            </tr></tfoot>
          )}
        </table>
      </Card>

      {removed.length > 0 && <RemovedList items={removed} onRestored={load} canEdit={canEdit} />}

      {undatedGrnsShown.length > 0 && (
        <div className="mt-5">
          <h2 className="font-display font-bold mb-1">GRNs with no date <span className="text-ink-faint font-normal text-sm">({undatedGrnsShown.length} GRN{undatedGrnsShown.length === 1 ? '' : 's'}, {undatedShown.length} lines)</span></h2>
          <p className="text-xs text-ink-faint mb-2">These GRNs printed no invoice no. and no date, so they aren't in any period's total yet. Attach each to its invoice — the PO's invoices are listed with their value to compare against the GRN — or, if it has no invoice in MFlow, set the date it was received.</p>
          <Card className="overflow-x-auto">
            <table className="w-full">
              <thead><tr>
                <th className={th}>Received</th><th className={th}>Customer</th><th className={th}>PO</th><th className={th}>GRN</th>
                <th className={thNum}>Units</th><th className={thNum}>GRN ₹</th>{canEdit && <><th className={th}>Attach to invoice</th><th className={th}>…or set date</th></>}
              </tr></thead>
              <tbody>{undatedGrnsShown.map(u => <UndatedGrnRow key={u.grnDocId} u={u} onDone={load} td={td} tdNum={tdNum} ctl={ctl} canEdit={canEdit} />)}</tbody>
            </table>
          </Card>
        </div>
      )}
    </div>
  )
}

function UndatedGrnRow({ u, onDone, td, tdNum, ctl, canEdit }: { u: UndatedGrn; onDone: () => void; td: string; tdNum: string; ctl: string; canEdit: boolean }) {
  // Preselect only when exactly one invoice on the PO is still without a GRN — otherwise the person compares and picks.
  const open = u.targets.map((t, i) => [t, i] as const).filter(([t]) => !t.hasGrn)
  const [pick, setPick] = useState(open.length === 1 ? String(open[0][1]) : '')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const fail = (e: unknown) => {
    const code = (() => { try { return JSON.parse((e as Error).message).error } catch { return '' } })()
    setMsg(code === 'stale' ? 'Already dated — refresh.' : ATTACH_ERRORS[code] ?? 'Could not save.')
  }
  const attach = async () => {
    const t = pick === '' ? null : u.targets[Number(pick)]
    if (!t) return
    setBusy(true); setMsg('')
    try {
      const r = await apiPostLong<{ ok?: boolean; needsConfirm?: boolean; attachedTo?: string[] }>('/billing/attach-grn', {
        fileHash: u.fileHash, ...(t.kind === 'challan' ? { challanIds: t.ids } : { importedInvoiceIds: t.ids }), confirm: true,
      })
      if (r.needsConfirm) { setMsg(`Already attached to ${r.attachedTo?.join(', ') || 'another invoice'} — use Upload GRN on that row.`); return }
      onDone()
    } catch (e) { fail(e) } finally { setBusy(false) }
  }
  const saveDate = async () => {
    if (!date) return
    setBusy(true); setMsg('')
    try { await apiPost('/billing/grn-date', { grnDocId: u.grnDocId, date }); onDone() } catch (e) { fail(e) } finally { setBusy(false) }
  }
  const label = (t: InvoiceTarget) => `${t.invoiceNo ?? 'Dispatch, no invoice no.'}${t.date ? ` · ${fmtDate(t.date)}` : ''}${t.value != null ? ` · ${inr(t.value)}` : ''}${t.kind === 'imported' ? ' (sheet)' : ''}${t.hasGrn ? ' · has a GRN' : ''}`
  return (
    <tr className="align-top">
      <td className={`${td} whitespace-nowrap`}>{fmtDate(u.uploadedAt)}{u.source === 'inbound_email' && <span className="block text-xs text-ink-faint">by email</span>}</td>
      <td className={td}>{u.customer}</td>
      <td className={`${td} font-mono whitespace-nowrap`}>{u.poNumber ?? '—'}</td>
      <td className={`${td} whitespace-nowrap`}>{u.fileUrl ? <a href={httpsOnly(u.fileUrl)} target="_blank" rel="noreferrer" className="text-accent hover:underline">{u.grnNumber ?? 'open'}</a> : (u.grnNumber ?? '—')}
        {u.invoiceNos.length > 0 && <span className="block text-xs text-ink-faint">cites {u.invoiceNos.join(', ')}</span>}</td>
      <td className={tdNum}>{u.units}<span className="block text-xs text-ink-faint">{u.lines} lines</span></td>
      <td className={tdNum}>{inr(u.value)}</td>
      {canEdit && <><td className={td}>
        {u.targets.length ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <select value={pick} disabled={busy} onChange={e => setPick(e.target.value)} className={`${ctl} max-w-[18rem]`} aria-label="Invoice">
              <option value="">Pick the invoice ({u.targets.length} on this PO)</option>
              {u.targets.map((t, i) => <option key={i} value={String(i)}>{label(t)}</option>)}
            </select>
            <button type="button" disabled={pick === '' || busy} onClick={attach} className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">{busy ? 'Attaching…' : 'Attach'}</button>
          </div>
        ) : <span className="text-xs text-ink-faint">{u.poNumber ? 'No invoice on this PO in MFlow yet' : 'No PO on the GRN'}</span>}
      </td>
      <td className={`${td} whitespace-nowrap`}>
        <input type="date" value={date} onChange={e => setDate(e.target.value)} className={ctl} aria-label="Date received" />
        <button type="button" disabled={!date || busy} onClick={saveDate} className="ml-2 text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">Save</button>
        {msg && <span className="block text-xs text-bad mt-1">{msg}</span>}
      </td></>}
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
interface Parsed { fileHash: string; parsedPoNumber: string | null; parsedLines: { clientSku: string; receivedQty: number }[]; split?: { poNumber: string; fileHash: string }[] }
// A consolidated Excel covering several POs (Hyperpure/Blinkit): one part per PO, each attached to its own invoice row.
interface SplitTarget { kind: 'challan' | 'imported'; ids: string[]; invoiceNo: string | null; date: string | null }
interface SplitPart { fileHash: string; poNumber: string; units: number; lines: number; alreadyInMflow: boolean; targets: SplitTarget[]; suggested: number | null }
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
  invoice_not_found: 'This invoice is no longer in MFlow. Refresh the page.',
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
  const [split, setSplit] = useState<SplitPart[] | null>(null)
  const [picks, setPicks] = useState<Record<string, string>>({})   // fileHash → target index ('' = no invoice row)

  const attach = async (p: Parsed, opts: { confirm?: boolean; pinMode?: 'move' | 'add' } = {}) => {
    const r = await apiPostLong<{ ok?: boolean; needsConfirm?: boolean; alreadyInMflow?: boolean; fileAdded?: boolean } & Partial<NeedsConfirm>>('/billing/attach-grn', {
      fileHash: p.fileHash, ...(row.challanIds.length ? { challanIds: row.challanIds } : { importedInvoiceIds: row.importedInvoiceIds }), ...(opts.confirm ? { confirm: true } : {}), ...(opts.pinMode ? { pinMode: opts.pinMode } : {}),
    })
    if (r.needsConfirm) { setCheck(r as NeedsConfirm); return }
    if (r.alreadyInMflow) window.alert(r.fileAdded ? 'This GRN was already in MFlow (from email). Its file is now kept with this invoice.' : 'This GRN was already in MFlow. It is now attached to this invoice.')
    onDone()
  }

  const onFile = async (f: File | undefined) => {
    if (!f) return
    setBusy(true); setMsg(''); setParsed(null); setCheck(null); setConfirmed(false); setPinMode(''); setSplit(null); setPicks({})
    try {
      const { results } = await apiPost<{ results: (Parsed & { error?: string })[] }>('/grn/resolve', {
        files: [{ fileName: f.name, fileUrl: await uploadGrnPdf(f, orgId), dataBase64: await toBase64(f) }],
      })
      const res = results[0]
      if (!res || res.error || !res.fileHash) { setMsg(ATTACH_ERRORS[res?.error ?? ''] ?? 'Could not read that file.'); return }
      if (res.split && res.split.length > 1) {
        const { parts } = await apiPost<{ parts: SplitPart[] }>('/billing/grn-split-plan', { clientGstin: row.clientGstin, fileHashes: res.split.map(s => s.fileHash) })
        // This row is where the upload started: its PO's part goes here unless the person changes it.
        const mine = new Set([...row.challanIds, ...row.importedInvoiceIds])
        setPicks(Object.fromEntries(parts.map(p => {
          const here = p.targets.findIndex(t => t.ids.some(id => mine.has(id)))
          const i = here >= 0 ? here : p.suggested
          return [p.fileHash, i != null ? String(i) : p.targets.length > 1 ? '?' : '']   // '?': several rows, the person picks
        })))
        setSplit(parts)
        return
      }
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

  const attachSplit = async () => {
    if (!split) return
    setBusy(true); setMsg('')
    try {
      const parts = split.map(p => {
        const t = picks[p.fileHash] === '' || picks[p.fileHash] == null ? null : p.targets[Number(picks[p.fileHash])]
        return { fileHash: p.fileHash, ...(t ? (t.kind === 'challan' ? { challanIds: t.ids } : { importedInvoiceIds: t.ids }) : {}) }
      })
      const r = await apiPostLong<{ ok: boolean; results: { poNumber: string | null; outcome: string; error?: string }[] }>('/billing/attach-grn-split', { clientGstin: row.clientGstin, parts })
      const failed = r.results.filter(x => x.outcome === 'error')
      if (failed.length) { setMsg(`Could not attach PO ${failed.map(f => f.poNumber ?? '?').join(', ')}. The others were attached.`); return }
      onDone()
    } catch (e) {
      setMsg(ATTACH_ERRORS[errCode(e)] ?? 'Could not attach the GRN.')
    } finally { setBusy(false) }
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
      {split && (
        <div className="rounded-lg border border-line bg-surface p-2.5 space-y-2 text-xs">
          <p className="text-ink-soft">This file covers <b className="text-ink">{split.length} POs</b>. Each PO's part goes to the invoice picked for it.</p>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr className="text-left text-ink-faint"><th className="pr-3 py-1 font-medium">PO</th><th className="pr-3 py-1 font-medium">Received</th><th className="py-1 font-medium">Attach to invoice</th></tr></thead>
              <tbody>
                {split.map(p => (
                  <tr key={p.fileHash} className="border-t border-line">
                    <td className="pr-3 py-1 font-mono whitespace-nowrap">{p.poNumber}{p.alreadyInMflow && <span className="block font-sans text-ink-faint">already in MFlow</span>}</td>
                    <td className="pr-3 py-1 whitespace-nowrap">{p.units} units · {p.lines} lines</td>
                    <td className="py-1">
                      <select value={picks[p.fileHash] ?? ''} disabled={busy} onChange={e => setPicks(x => ({ ...x, [p.fileHash]: e.target.value }))}
                        className={`border rounded px-1.5 py-0.5 bg-surface max-w-full ${picks[p.fileHash] === '?' ? 'border-warn' : 'border-line'}`}>
                        {picks[p.fileHash] === '?' && <option value="?" disabled>Pick the invoice ({p.targets.length} on this PO)</option>}
                        {p.targets.map((t, i) => <option key={i} value={String(i)}>{t.invoiceNo ?? 'Dispatch, no invoice no.'}{t.date ? ` · ${t.date}` : ''}{t.kind === 'imported' ? ' (sheet)' : ''}</option>)}
                        <option value="">{p.targets.length ? 'None of these: keep as its own GRN row' : 'No invoice on this PO: keep as its own GRN row'}</option>
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="button" onClick={attachSplit} disabled={busy || Object.values(picks).includes('?')}
            className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">{busy ? 'Attaching… (can take a minute)' : 'Attach all'}</button>
        </div>
      )}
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

// Import invoices made outside MFlow: the old Google Sheet ("B2B Summary" tab, downloaded as .xlsx), or individual
// invoice PDFs (each read by the server into one row of the same plan; imported unpaid, the PDF linked) — spec
// 2026-10-18-imported-invoices-from-sheet.md. Preview first: every invoice from 1 Sep 2026, its client (from MFlow, or
// suggested from the PO's shape), payment, dispatch date and issues. Changing a client or skipping re-runs the preview
// with the same decisions commit will use, so what's shown is what gets written.
interface ImportRow {
  sheetRow: number; sheetInvoiceNo: string; invoiceNo: string; invoiceDate: string; dispatchDate: string; dispatchDateSource: 'sheet' | 'invoice_date'
  poNumber: string | null; total: number; clientGstin: string | null; clientName: string | null; clientSource: 'mflow' | 'suggested' | 'chosen' | null
  paid: boolean; outstanding: number; arStatus: 'open' | 'settled'
  issues: { code: string; detail: string }[]; decision: 'import' | 'skip'
  renames: { from: string; to: string; clientName: string | null }[]
}
interface ImportPlan {
  rows: ImportRow[]; clients: { gstin: string; name: string }[]
  summary: { parsed: number; beforeCutoff: number; notAnInvoice: number; inScope: number; toImport: number; toSkip: number; invoiced: number; outstanding: number; issues: Record<string, number> }
}
type ImportDecisions = Record<string, { skip?: boolean; clientGstin?: string }>
const IMPORT_ERRORS: Record<string, string> = {
  no_summary_tab: 'No tab with an "Invoice Number" header was found. Download the Google Sheet as Excel (.xlsx) and pick that file.',
  sheet_unreadable: 'Could not read that file. Download the Google Sheet as Excel (.xlsx) and try again.',
  bad_request: 'Pick an .xlsx file or invoice PDFs.',
}
// Why an invoice PDF didn't become a row.
const PDF_ISSUES: Record<string, string> = {
  not_an_invoice: "isn't a tax invoice (a GRN, PO or note?)",
  not_our_invoice: "isn't one of our invoices — the seller GSTIN is someone else's",
  unreadable: "couldn't read the invoice number, date or total",
  before_cutoff: 'is dated before 1 Sep 2026 — too old to import',
  expired: 'was read too long ago — pick it again',
  pdf_unreadable: "couldn't be read",
  upload_failed: "couldn't be uploaded",
}
interface PdfFile { fileHash: string; sheetRow: number; fileName: string | null; fileUrl: string | null; invoiceNo: string | null; buyer: string | null; issue: string | null }

function ImportInvoicesCard({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [data, setData] = useState<string | null>(null)
  // Invoice PDFs instead of the sheet: each read once by the server; preview/commit send only their hashes.
  const [pdfHashes, setPdfHashes] = useState<string[] | null>(null)
  const [pdfFiles, setPdfFiles] = useState<PdfFile[]>([])
  const [failed, setFailed] = useState<{ name: string; issue: string }[]>([])
  const [progress, setProgress] = useState('')
  const [plan, setPlan] = useState<ImportPlan | null>(null)
  const [decisions, setDecisions] = useState<ImportDecisions>({})
  const [showAll, setShowAll] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [result, setResult] = useState<{ imported: number; updated: number; renamed: string[]; renameStale: string[]; receivablesOpen: number; receivablesSettled: number; receivablesKept: number; linked?: number } | null>(null)

  const preview = async (d: string, dec: ImportDecisions) => {
    setBusy(true); setMsg('')
    try { setPlan(await apiPost<ImportPlan>('/billing/invoice-import/preview', { dataBase64: d, decisions: dec })) }
    catch (e) { setMsg(IMPORT_ERRORS[errCode(e)] ?? 'Could not read the sheet.') }
    finally { setBusy(false) }
  }
  const previewPdfs = async (hashes: string[], dec: ImportDecisions) => {
    setBusy(true); setMsg('')
    try {
      const p = await apiPost<ImportPlan & { files: PdfFile[] }>('/billing/invoice-pdf/preview', { fileHashes: hashes, decisions: dec })
      setPlan(p); setPdfFiles(p.files)
    } catch { setMsg('Could not check those invoices. Try again.') }
    finally { setBusy(false) }
  }
  // Upload + read each PDF (3 at a time — Claude takes ~10 s a PDF), then preview them together.
  const onPdfs = async (fs: File[]) => {
    setData(null); setPlan(null); setPdfFiles([]); setFailed([]); setDecisions({}); setResult(null); setMsg(''); setBusy(true)
    const hashes: (string | null)[] = fs.map(() => null)
    const bad: { name: string; issue: string }[] = []
    let done = 0, next = 0
    setProgress(`Reading ${fs.length} PDF${fs.length > 1 ? 's' : ''}…`)
    const worker = async () => {
      while (next < fs.length) {
        const i = next++, f = fs[i]
        try {
          let fileUrl: string
          try { fileUrl = await uploadPhoto(f, orgId, 'invoices') } catch { bad.push({ name: f.name, issue: 'upload_failed' }); continue }
          const r = await apiPostLong<{ fileHash: string }>('/billing/invoice-pdf/read', { fileName: f.name, fileUrl, dataBase64: await toBase64(f) })
          hashes[i] = r.fileHash
        } catch { bad.push({ name: f.name, issue: 'pdf_unreadable' }) }
        finally { done++; setProgress(`Read ${done} of ${fs.length}…`) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, fs.length) }, worker))
    setProgress(''); setFailed(bad); setBusy(false)
    const ok = [...new Set(hashes.filter((h): h is string => !!h))]
    setPdfHashes(ok)
    if (ok.length) await previewPdfs(ok, {})
  }
  const onPick = async (list: FileList | null) => {
    const fs = Array.from(list ?? [])
    if (!fs.length) return
    const pdfs = fs.filter(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name))
    if (pdfs.length) {
      if (pdfs.length !== fs.length) { setMsg('Pick either the .xlsx sheet or invoice PDFs, not both.'); return }
      if (pdfs.length > 50) { setMsg('Up to 50 PDFs at a time.'); return }
      return onPdfs(pdfs)
    }
    if (fs.length > 1) { setMsg('Pick one .xlsx file.'); return }
    const d = await toBase64(fs[0])
    setPdfHashes(null); setPdfFiles([]); setFailed([])
    setData(d); setDecisions({}); setResult(null)
    await preview(d, {})
  }
  const decide = (row: number, patch: { skip?: boolean; clientGstin?: string }) => {
    const next = { ...decisions, [row]: { ...decisions[row], ...patch } }
    setDecisions(next)
    if (pdfHashes) previewPdfs(pdfHashes, next)
    else if (data) preview(data, next)
  }
  const commit = async () => {
    if ((!data && !pdfHashes) || !plan) return
    if (!window.confirm(`Import ${plan.summary.toImport} invoices into B2B Billing and receivables?${plan.rows.some(r => r.renames.length) ? ' MFlow invoices with a clashing number will be renamed as shown.' : ''}`)) return
    setBusy(true); setMsg('')
    try {
      setResult(pdfHashes
        ? await apiPost('/billing/invoice-pdf/commit', { fileHashes: pdfHashes, decisions })
        : await apiPost('/billing/invoice-import/commit', { dataBase64: data, decisions }))
    }
    catch (e) { setMsg(IMPORT_ERRORS[errCode(e)] ?? 'The import failed. Nothing may have been written; try again.') }
    finally { setBusy(false) }
  }
  const isPdf = !!pdfHashes
  const pdfProblems = [...failed, ...pdfFiles.filter(f => f.issue).map(f => ({ name: f.invoiceNo ? `${f.invoiceNo} (${f.fileName ?? 'PDF'})` : f.fileName ?? 'PDF', issue: f.issue! }))]

  const lakh = (n: number) => `₹${(n / 100000).toFixed(1)}L`
  // A handful of PDFs: show every row — the person wants to see each invoice they picked.
  const rows = plan ? (showAll || pdfHashes ? plan.rows : plan.rows.filter(r => r.issues.length || r.decision === 'skip')) : []
  const renames = plan ? plan.rows.flatMap(r => r.renames) : []
  return (
    <Card className="p-3 mb-3 text-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <b>Import invoices made outside MFlow</b>
        <span className="text-xs text-ink-faint">The old Google Sheet downloaded as Excel (.xlsx), or one or more invoice PDFs. Invoices dated from 1 Sep 2026 are imported; older ones are ignored. A PDF imports as unpaid.</span>
        <span className="ml-auto flex items-center gap-2">
          <label className={`text-xs font-semibold border border-line rounded-lg px-2.5 py-1 ${busy ? 'opacity-40' : 'cursor-pointer hover:bg-surface-alt'}`}>
            {busy ? (progress || 'Working…') : data || pdfHashes ? 'Pick other files' : 'Choose .xlsx or PDFs'}
            <input type="file" className="hidden" disabled={busy} multiple accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.pdf,application/pdf"
              onChange={e => { onPick(e.target.files); e.target.value = '' }} />
          </label>
          <button type="button" onClick={onCancel} className="text-xs text-ink-faint hover:underline">Close</button>
        </span>
      </div>
      {msg && <p className="text-xs text-bad">{msg}</p>}
      {isPdf && pdfProblems.length > 0 && !result && (
        <div className="text-xs text-warn">{pdfProblems.map((p, i) => <span key={i} className="block">Not imported: {p.name} {PDF_ISSUES[p.issue] ?? p.issue}.</span>)}</div>
      )}
      {result ? (
        <div className="text-xs space-y-1">
          <p className="text-good font-semibold">Imported {result.imported} new{isPdf ? '' : `, updated ${result.updated}`}. Receivables: {result.receivablesOpen} open, {result.receivablesSettled} settled{result.receivablesKept ? `, ${result.receivablesKept} left as you settled them` : ''}.{result.linked ? ` PDF linked to ${result.linked} invoice${result.linked > 1 ? 's' : ''} already in MFlow.` : ''}</p>
          {result.renamed.length > 0 && <p>Renamed in MFlow: {result.renamed.join(', ')}</p>}
          {result.renameStale.length > 0 && <p className="text-warn">Not renamed (changed since the preview): {result.renameStale.join(', ')}</p>}
          <button type="button" onClick={onDone} className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt">Done</button>
        </div>
      ) : plan && (
        <>
          <p className="text-xs text-ink-soft tabular-nums">
            {isPdf
              ? <><b className="text-ink">{plan.summary.inScope}</b> invoice PDF{plan.summary.inScope === 1 ? '' : 's'} read.</>
              : <><b className="text-ink">{plan.summary.inScope}</b> invoices from 1 Sep 2026 ({plan.summary.beforeCutoff} older ignored{plan.summary.notAnInvoice ? `, ${plan.summary.notAnInvoice} rows that aren't invoices` : ''}).</>}
            {' '}Import <b className="text-ink">{plan.summary.toImport}</b> · {lakh(plan.summary.invoiced)} invoiced · {lakh(plan.summary.outstanding)} still owed
            {plan.summary.toSkip ? <> · skip <b className="text-ink">{plan.summary.toSkip}</b></> : null}
          </p>
          {renames.length > 0 && (
            <p className="text-xs text-warn">Number clash: MFlow's {renames.map(r => `${r.from} (${r.clientName ?? 'client'}) becomes ${r.to}`).join('; ')}. The sheet's invoice gets its own suffix, so each is a separate row.</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-left text-[10.5px] uppercase tracking-wide text-ink-faint">
                <th className="px-2 py-1">Import</th><th className="px-2 py-1">Invoice</th><th className="px-2 py-1">Invoice date</th><th className="px-2 py-1">Dispatched</th>
                <th className="px-2 py-1">PO</th><th className="px-2 py-1 text-right">₹</th><th className="px-2 py-1">Client</th><th className="px-2 py-1">Payment</th><th className="px-2 py-1">Check</th>
              </tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.sheetRow} className={`border-t border-line ${r.decision === 'skip' ? 'opacity-60' : ''}`}>
                    <td className="px-2 py-1"><input type="checkbox" checked={r.decision === 'import'} disabled={busy || !r.clientGstin} onChange={e => decide(r.sheetRow, { skip: !e.target.checked })} /></td>
                    <td className="px-2 py-1 whitespace-nowrap font-medium">{r.invoiceNo}{r.invoiceNo !== r.sheetInvoiceNo && <span className="text-ink-faint font-normal"> ({isPdf ? 'PDF' : 'sheet'}: {r.sheetInvoiceNo})</span>}
                      {isPdf && (() => { const f = pdfFiles.find(x => x.sheetRow === r.sheetRow); return f?.fileUrl ? <a href={f.fileUrl} target="_blank" rel="noreferrer" className="ml-1 text-[10px] font-normal text-accent hover:underline">PDF</a> : null })()}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{fmtDay(r.invoiceDate)}</td>
                    <td className={`px-2 py-1 whitespace-nowrap ${r.dispatchDateSource === 'sheet' ? '' : 'text-warn'}`} title={r.dispatchDateSource === 'sheet' ? `From the ${isPdf ? 'PDF' : 'sheet'}` : `No dispatch date in the ${isPdf ? 'PDF' : 'sheet'} — using the invoice date`}>
                      {fmtDay(r.dispatchDate)}{r.dispatchDateSource === 'sheet' ? '' : '?'}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap">{r.poNumber ?? '—'}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{inr(r.total)}</td>
                    <td className="px-2 py-1">
                      <select value={r.clientGstin ?? ''} disabled={busy} onChange={e => decide(r.sheetRow, { clientGstin: e.target.value, skip: false })}
                        className={`border rounded px-1 py-0.5 bg-surface max-w-[11rem] ${r.clientSource === 'mflow' || r.clientSource === 'chosen' ? 'border-line' : 'border-warn'}`}>
                        {!r.clientGstin && <option value="">pick client…</option>}
                        {plan.clients.map(c => <option key={c.gstin} value={c.gstin}>{c.name}</option>)}
                      </select>
                      {r.clientSource === 'suggested' && <span className="ml-1 text-[10px] text-warn">suggested</span>}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap">{!r.paid ? <span className="text-warn">unpaid {inr(r.outstanding)}</span> : r.arStatus === 'settled' ? 'paid' : <span className="text-warn">owes {inr(r.outstanding)}</span>}</td>
                    <td className="px-2 py-1 text-ink-soft">{r.issues.map(i => <span key={i.code} className="block">{i.detail}</span>)}</td>
                  </tr>
                ))}
                {!rows.length && <tr><td colSpan={9} className="px-2 py-3 text-ink-faint">{isPdf ? 'No invoice to import.' : 'Nothing to check — every invoice matched a client in MFlow.'}</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="flex items-center gap-3">
            <button type="button" onClick={commit} disabled={busy || !plan.summary.toImport}
              className="text-xs font-semibold border border-line rounded-lg px-2.5 py-1 hover:bg-surface-alt disabled:opacity-40">Import {plan.summary.toImport} invoices</button>
            {!isPdf && <button type="button" onClick={() => setShowAll(v => !v)} className="text-xs text-accent hover:underline">{showAll ? 'Show only rows to check' : `Show all ${plan.rows.length} rows`}</button>}
          </div>
        </>
      )}
    </Card>
  )
}

// Remove a duplicate from a row: one of its GRNs, or the sheet invoice behind it. Soft and audited — it moves to the
// "Removed" list below, where it can be restored. MFlow dispatches / tax invoices aren't removable here.
interface RemovedItem { kind: 'grn' | 'invoice'; id: string; label: string; invoiceNo: string | null; value: number; client: string; removedAt: string; removedByName: string | null; reason: string | null }

function RemoveCard({ row, onDone, onCancel }: { row: Row; onDone: () => void; onCancel: () => void }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const remove = async (kind: 'grn' | 'invoice', id: string, what: string) => {
    if (!reason.trim()) { setMsg('Say why first (e.g. "same GRN received as PDF and Excel").'); return }
    if (!window.confirm(`Remove ${what} from B2B Billing?${kind === 'invoice' ? ' Its money-owed entry is cancelled too.' : ''} You can restore it from the Removed list.`)) return
    setBusy(true); setMsg('')
    try { await apiPost('/billing/remove', { kind, id, reason: reason.trim() }); onDone() }
    catch (e) { setMsg(errCode(e) === 'stale' ? 'Already removed — refresh the page.' : 'Could not remove it.') }
    finally { setBusy(false) }
  }
  const several = row.grnDocs.length > 1
  return (
    <div className="pt-2 text-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ink-soft">Remove a duplicate from invoice <b className="text-ink">{row.invoiceNo ?? 'pending'}</b>{several && <> — it has <b className="text-ink">{row.grnDocs.length} GRNs</b> totalling {inr(row.grnValue)}</>}</span>
        <input value={reason} onChange={e => setReason(e.target.value)} maxLength={300} placeholder="Why? (required)"
          className="text-xs border border-line rounded-lg px-2 py-1 bg-surface w-72" />
        <button type="button" onClick={onCancel} className="text-xs text-ink-faint hover:underline">Cancel</button>
      </div>
      <div className="space-y-1">
        {row.grnDocs.map(g => (
          <div key={g.id} className="flex flex-wrap items-center gap-x-3 text-xs">
            <span className="w-48">GRN <b>{g.grnNumber ?? '(no number)'}</b></span>
            <span className="w-24 tabular-nums">{inr(g.value)}</span>
            <span className="text-ink-faint w-56">{g.source === 'inbound_email' ? 'by email' : g.source === 'upload' ? 'uploaded' : g.source ?? ''}{g.uploadedAt ? ` · ${fmtDate(g.uploadedAt)}` : ''}{g.fileUrl ? ' · ' : ''}{g.fileUrl && <a href={g.fileUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">open</a>}</span>
            <button type="button" disabled={busy} onClick={() => remove('grn', g.id, `GRN ${g.grnNumber ?? '(no number)'} (${inr(g.value)})`)}
              className="text-bad hover:underline disabled:opacity-40">Remove GRN</button>
          </div>
        ))}
        {row.importedInvoices.map(i => (
          <div key={i.id} className="flex flex-wrap items-center gap-x-3 text-xs">
            <span className="w-48">Imported invoice <b>{i.invoiceNo}</b></span>
            <span className="w-24 tabular-nums">{inr(i.total)}</span>
            <span className="text-ink-faint w-56">imported from {i.source === 'pdf' ? 'its PDF' : 'the invoice sheet'}{i.fileUrl && <> · <a href={i.fileUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">open</a></>}</span>
            <button type="button" disabled={busy} onClick={() => remove('invoice', i.id, `imported invoice ${i.invoiceNo} (${inr(i.total)})`)}
              className="text-bad hover:underline disabled:opacity-40">Remove invoice</button>
          </div>
        ))}
        {row.challanIds.length > 0 && <p className="text-[11px] text-ink-faint">The MFlow dispatch / tax invoice on this row can't be removed here — receivables, stock and traceability depend on it.</p>}
      </div>
      {msg && <p className="text-xs text-bad">{msg}</p>}
    </div>
  )
}

function RemovedList({ items, onRestored, canEdit }: { items: RemovedItem[]; onRestored: () => void; canEdit: boolean }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const restore = async (it: RemovedItem) => {
    setBusy(it.id)
    try { await apiPost('/billing/restore', { kind: it.kind, id: it.id }); onRestored() }
    catch { window.alert('Could not restore it — refresh and try again.') }
    finally { setBusy(null) }
  }
  return (
    <div className="mt-5">
      <button type="button" onClick={() => setOpen(v => !v)} className="font-display font-bold text-sm hover:underline">
        {open ? '▾' : '▸'} Removed <span className="text-ink-faint font-normal">({items.length})</span>
      </button>
      {open && (
        <Card className="overflow-x-auto mt-1">
          <table className="w-full text-xs">
            <thead><tr className="text-left text-[10.5px] uppercase tracking-wide text-ink-faint">
              <th className="px-3 py-2">What</th><th className="px-3 py-2">Invoice</th><th className="px-3 py-2">Customer</th><th className="px-3 py-2 text-right">₹</th>
              <th className="px-3 py-2">Removed</th><th className="px-3 py-2">Why</th><th className="px-3 py-2"></th>
            </tr></thead>
            <tbody>
              {items.map(it => (
                <tr key={it.id} className="border-t border-line">
                  <td className="px-3 py-1.5">{it.label}</td><td className="px-3 py-1.5">{it.invoiceNo ?? '—'}</td><td className="px-3 py-1.5">{it.client}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{inr(it.value)}</td>
                  <td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(it.removedAt)}{it.removedByName ? ` · ${it.removedByName}` : ''}</td>
                  <td className="px-3 py-1.5 text-ink-soft">{it.reason}</td>
                  <td className="px-3 py-1.5">{canEdit && <button type="button" disabled={busy === it.id} onClick={() => restore(it)} className="text-accent hover:underline disabled:opacity-40">Restore</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  )
}
