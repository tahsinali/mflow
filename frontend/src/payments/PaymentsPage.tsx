import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, apiPost, apiGetBlob, apiErrorCode } from '../api/client'
import { useAuth, useReadOnly } from '../auth/AuthContext'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import Card from '../ui/Card'
import Badge, { type BadgeTone } from '../ui/Badge'
import SegmentedControl from '../ui/SegmentedControl'

// What clients actually paid, invoice by invoice. Noice (Zoho) and Eternal (Hyperpure, Blinkit) email an advice with a
// per-invoice split; Firstclub sends nothing, so its credits come off the bank statement. MFlow suggests which invoice
// each part of the money settles; a plant manager or accountant confirms every one — nothing is marked paid on its own.
// Spec: docs/superpowers/specs/2026-10-25-b2b-payments-design.md

type Status = 'awaiting' | 'confirmed' | 'parked' | 'dismissed'
interface PayLine {
  _id: string; rawInvoiceNo: string | null; rawBillAmount: number | null; rawTds: number | null; amount: number; tds?: number | null
  invoice: { kind: 'challan' | 'imported' | null; id: string | null; invoiceNo: string | null; clientGstin: string | null }
  suggestedBy: 'number+amount' | 'number' | 'amount' | 'manual' | 'sheet' | null; creditNoteId: string | null
}
interface Payment {
  _id: string; source: 'zoho_advice' | 'eternal_advice' | 'bank' | 'manual' | 'sheet'; status: Status; parkReason: string | null
  payerName: string | null; channel: string | null; clientGstins: string[]; utr: string | null; paymentNo: string | null
  paidOn: string | null; amount: number; emailSubject: string | null; lines: PayLine[]
  deductions?: { ref: string | null; date: string | null; description: string | null; amount: number }[]; deductionTotal?: number | null
  confirmedByName: string | null; confirmedAt: string | null; dismissedReason: string | null; createdAt: string
  seenInBank?: { date: string; description: string } | null
  bankLine?: { description: string | null } | null
}
interface Target {
  kind: 'challan' | 'imported'; id: string; ids: string[]; invoiceNo: string | null; clientGstin: string; customer: string; date: string | null
  invoiceValue: number; grnValue: number | null; basis: 'invoice' | 'grn'
  basisValue: number; tds: number; creditNotes: number; grnShort: number; expected: number; paid: number; remaining: number; status: string
}
interface CreditNoteRef { id: string; number: string | null; amount: number; appliesTo: string | null; clientGstin: string | null }
interface BankCredit {
  statementId: string; date: string; description: string; amount: number; utr: string | null; channel: string; payerLabel: string
  suggestion: { kind: 'challan' | 'imported'; id: string; invoiceNo: string | null; date: string | null; expected: number } | null
  alternatives: number
}
interface TdsRow { clientGstin: string; customer: string; quarter: string; tds: number; payments: number; invoices: number }

const inr = (n: number | null | undefined) => n == null ? '—' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const day = (s: string | null | undefined) => s ? new Date(`${s.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—'
const tol = (n: number) => Math.max(2, Math.abs(n) * 0.0002)

const PARK_TEXT: Record<string, string> = {
  not_a_payment_advice: "the PDF doesn't look like a payment advice",
  company_identity_unset: 'our legal name / GSTIN is not set in Company Profile',
  payee_not_us: "it doesn't appear to be addressed to our company",
  no_utr: 'no UTR could be read',
  no_date: 'no payment date could be read',
  no_clients_for_payer: 'no client is tagged with this payer\'s channel on Settings > Clients',
  unknown_payer: "it was paid by a GSTIN that isn't one of this payer's clients",
  no_pdf: 'the email had no PDF attached',
  exception: 'an unexpected error while reading it',
}
const parkText = (r: string | null) => !r ? '' : PARK_TEXT[r] ?? (r.startsWith('arithmetic:') ? "its figures didn't add up on our read — likely a misread digit" : r)
const CONFIRM_ERR: Record<string, string> = {
  unmatched_line: 'Every line needs an invoice before the payment can be confirmed.',
  unknown_invoice: "One of the invoices isn't an open invoice of this client — reload.",
  amount_mismatch: 'The parts must add up to the credit.',
  bad_lines: 'Something about the lines was off — reload and try again.',
  not_awaiting: 'Someone else just acted on this — reload.',
  unknown_credit_note: "That credit note isn't one of this client's.",
  duplicate_utr: 'This credit is already recorded.',
  unknown_credit: 'That credit is no longer on the bank statement — reload.',
}
const SUGGESTED: Record<string, { tone: BadgeTone; label: string; title: string }> = {
  'number+amount': { tone: 'good', label: 'number + amount', title: 'The invoice number and the amount both agree' },
  number: { tone: 'warn', label: 'number only', title: "The invoice number matches but the amount doesn't — check the figures" },
  amount: { tone: 'warn', label: 'by amount', title: 'The printed number matched no invoice; this one fits the amount (a typo?)' },
  manual: { tone: 'neutral', label: 'picked', title: 'Picked by hand' },
  sheet: { tone: 'neutral', label: 'sheet', title: 'From the old invoice sheet' },
}
const SOURCE_LABEL: Record<Payment['source'], string> = { zoho_advice: 'Advice', eternal_advice: 'Advice', bank: 'Bank credit', manual: 'By hand', sheet: 'Invoice sheet' }

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}
async function openPdf(id: string, onErr: (m: string) => void) {
  const tab = window.open('', '_blank')
  try {
    const url = URL.createObjectURL(await apiGetBlob(`/payments/${id}/pdf`))
    if (tab) tab.location.href = url; else window.open(url, '_blank')
    setTimeout(() => URL.revokeObjectURL(url), 30 * 60_000)
  } catch { tab?.close(); onErr('Could not open the advice PDF.') }
}
// "MS001236 · 15 Oct · NOICE · owes ₹12,406.44"
const targetLabel = (t: Target) => `${t.invoiceNo ?? '(no number)'} · ${day(t.date)} · ${t.customer} · ${t.remaining > tol(t.expected) ? `owes ${inr(t.remaining)}` : 'paid'}`

type Tab = 'todo' | 'bank' | 'confirmed' | 'tds'

export default function PaymentsPage() {
  const { user } = useAuth()
  const ro = useReadOnly()
  const allowed = !!user?.roles.some(r => r === 'plant_manager' || r === 'accountant')
  const [tab, setTab] = useState<Tab>('todo')
  const [rows, setRows] = useState<Payment[]>([])
  const [credits, setCredits] = useState<BankCredit[]>([])
  const [tds, setTds] = useState<TdsRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    setErr('')
    try {
      if (tab === 'bank') setCredits((await apiGet<{ rows: BankCredit[] }>('/payments/bank-credits')).rows)
      else if (tab === 'tds') setTds((await apiGet<{ rows: TdsRow[] }>('/payments/tds')).rows)
      else setRows((await apiGet<{ rows: Payment[] }>(`/payments?tab=${tab}`)).rows)
    } catch { setErr('Could not load payments.') }
    finally { setLoaded(true) }
  }, [tab])
  useEffect(() => { if (allowed) load() }, [load, allowed])

  const onUpload = async (files: FileList | null) => {
    if (!files?.length) return
    setUploading(true); setMsg('')
    const out: string[] = []
    try {
      for (const f of Array.from(files)) {
        try {
          const r = await apiPost<{ status: string; reason: string; utr?: string }>('/payments/upload', { dataBase64: await readBase64(f) })
          out.push(`${f.name}: ${r.status === 'awaiting' ? 'read — to confirm below'
            : r.status === 'parked' ? `parked — ${parkText(r.reason)}`
            : r.reason === 'duplicate_utr' ? `already recorded (UTR ${r.utr ?? ''})` : r.reason === 'duplicate_file' ? 'already here' : r.reason}`)
        } catch { out.push(`${f.name}: could not be read — is it the payment advice PDF?`) }
      }
      setMsg(out.join(' · ')); setTab('todo'); await load()
    } finally { setUploading(false); if (fileRef.current) fileRef.current.value = '' }
  }

  if (!allowed) return <div className="p-6 text-sm text-ink-soft">Payments are open to the plant manager and accountant only.</div>

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4 text-ink">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight">Payments</h1>
          <p className="text-sm text-ink-soft">What each client paid, invoice by invoice. MFlow suggests the invoice; you confirm. Confirmed payments show on B2B Billing and settle the receivable.</p>
        </div>
        <div className="flex items-center gap-2">
          <input ref={fileRef} type="file" multiple accept="application/pdf,.pdf" className="hidden" onChange={e => onUpload(e.target.files)} />
          {!ro && <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}
            className="rounded-lg border border-line px-3 py-1.5 text-xs font-semibold hover:bg-surface-alt disabled:opacity-50"
            title="A Noice (Zoho) or Eternal payment advice that didn't come by email — several at once is fine">{uploading ? 'Reading…' : 'Upload advices'}</button>}
        </div>
      </div>
      {msg && <p className="text-xs text-ink-soft">{msg}</p>}

      <SegmentedControl options={[{ value: 'todo', label: 'To confirm' }, { value: 'bank', label: 'Firstclub credits' }, { value: 'confirmed', label: 'Confirmed' }, { value: 'tds', label: 'TDS' }]}
        value={tab} onChange={v => { setTab(v as Tab); setOpen(null); setLoaded(false) }} />
      {err && <p className="text-sm text-bad">{err}</p>}

      {tab === 'todo' && (
        loaded && !rows.length ? <Card className="p-4 text-sm text-ink-soft">Nothing to confirm. Advices arrive by email from Noice and Eternal, or upload one above.</Card>
        : rows.map(p => (
          <Card key={p._id} className="p-3">
            <button type="button" className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 text-left" onClick={() => setOpen(o => o === p._id ? null : p._id)}>
              <span className="font-semibold">{p.payerName ?? 'Unknown payer'}</span>
              <span className="text-sm tabular-nums">{inr(p.amount)}</span>
              <span className="text-xs text-ink-soft">{day(p.paidOn)}</span>
              <span className="text-xs text-ink-faint">UTR {p.utr ?? '—'}{p.paymentNo ? ` · Payment# ${p.paymentNo}` : ''}</span>
              <span className="text-xs text-ink-soft">{p.lines.length} invoice{p.lines.length === 1 ? '' : 's'}</span>
              {p.status === 'parked'
                ? <Badge tone="warn">parked</Badge>
                : <Badge tone="neutral">{p.lines.filter(l => l.invoice?.id).length}/{p.lines.length} matched</Badge>}
              {p.seenInBank && <span className="text-[11px] text-good" title={p.seenInBank.description}>seen in bank {day(p.seenInBank.date)} ✓</span>}
              <span className="ml-auto text-xs text-accent">{open === p._id ? 'Close' : 'Review'}</span>
            </button>
            {p.status === 'parked' && <p className="mt-1 text-xs text-warn">Parked because {parkText(p.parkReason)}.</p>}
            {open === p._id && <PaymentDetail id={p._id} onDone={() => { setOpen(null); load() }} onErr={setErr} />}
          </Card>
        ))
      )}

      {tab === 'bank' && <BankCredits credits={credits} loaded={loaded} onDone={load} onErr={setErr} />}

      {tab === 'confirmed' && <Confirmed rows={rows} loaded={loaded} onDone={load} onErr={setErr} />}

      {tab === 'tds' && (
        <Card className="overflow-x-auto">
          <div className="flex items-center justify-between p-3">
            <p className="text-xs text-ink-soft">TDS the clients withheld (0.1% of taxable value, u/s 194Q), from confirmed payments — check it against Form 26AS before claiming the credit.</p>
            <CsvButton label="Export CSV" disabled={!tds.length} onClick={() => downloadCsv(`tds-by-quarter-${csvStamp()}.csv`, toCsv(tds, [
              { header: 'Quarter', value: r => r.quarter }, { header: 'Client', value: r => r.customer }, { header: 'GSTIN', value: r => r.clientGstin },
              { header: 'TDS', value: r => r.tds }, { header: 'Invoices', value: r => r.invoices }, { header: 'Payments', value: r => r.payments },
            ]))} />
          </div>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10.5px] uppercase tracking-wide text-ink-faint">
              <th className="px-3 py-2">Quarter</th><th className="px-3 py-2">Client</th><th className="px-3 py-2">GSTIN</th>
              <th className="px-3 py-2 text-right">TDS</th><th className="px-3 py-2 text-right">Invoices</th><th className="px-3 py-2 text-right">Payments</th>
            </tr></thead>
            <tbody>
              {tds.map(r => (
                <tr key={`${r.clientGstin}|${r.quarter}`} className="border-t border-line">
                  <td className="px-3 py-2 whitespace-nowrap">{r.quarter}</td><td className="px-3 py-2">{r.customer}</td>
                  <td className="px-3 py-2 text-xs text-ink-soft">{r.clientGstin}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{inr(r.tds)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.invoices}</td><td className="px-3 py-2 text-right tabular-nums">{r.payments}</td>
                </tr>
              ))}
              {loaded && !tds.length && <tr><td colSpan={6} className="px-3 py-3 text-ink-soft">No confirmed payments yet.</td></tr>}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  )
}

// ---- one advice: check each line's invoice, then confirm -------------------------------------------------

function PaymentDetail({ id, onDone, onErr }: { id: string; onDone: () => void; onErr: (m: string) => void }) {
  const ro = useReadOnly()
  const [p, setP] = useState<Payment | null>(null)
  const [targets, setTargets] = useState<Target[]>([])
  const [cns, setCns] = useState<CreditNoteRef[]>([])
  const [pick, setPick] = useState<Record<string, string>>({})        // lineId → target id
  const [cnPick, setCnPick] = useState<Record<string, string>>({})    // lineId → credit note id
  const [busy, setBusy] = useState(false)
  const [lineErr, setLineErr] = useState('')

  useEffect(() => {
    apiGet<{ payment: Payment; targets: Target[]; creditNotes: CreditNoteRef[] }>(`/payments/${id}`).then(r => {
      setP(r.payment); setTargets(r.targets); setCns(r.creditNotes)
      setPick(Object.fromEntries(r.payment.lines.map(l => [l._id, l.invoice?.id ? String(l.invoice.id) : ''])))
    }).catch(() => onErr('Could not load that payment.'))
  }, [id, onErr])

  const byId = useMemo(() => new Map(targets.map(t => [t.id, t])), [targets])
  if (!p) return <p className="mt-2 text-xs text-ink-faint">Loading…</p>

  // After this payment: what the invoice would still be owed. A shortfall equal to one of the client's credit notes is
  // most likely that note's deduction landing on this bill (D10) — offered, never assumed.
  const after = (l: PayLine) => {
    const t = byId.get(pick[l._id])
    if (!t) return null
    const cn = cns.find(c => c.id === cnPick[l._id])
    const remaining = Math.round((t.remaining - l.amount - (cn ? cn.amount : 0)) * 100) / 100
    return { t, remaining }
  }
  const cnSuggest = (l: PayLine, remaining: number) => cns.filter(c => c.clientGstin === byId.get(pick[l._id])?.clientGstin && Math.abs(c.amount - remaining) <= 1)

  const confirm = async () => {
    setBusy(true); setLineErr('')
    try {
      await apiPost(`/payments/${id}/confirm`, { lines: p.lines.map(l => {
        const t = byId.get(pick[l._id])
        return { lineId: l._id, invoice: t ? { kind: t.kind, id: t.id } : null, creditNoteId: cnPick[l._id] || null }
      }) })
      onDone()
    } catch (e) { setLineErr(CONFIRM_ERR[apiErrorCode(e)] ?? 'Could not confirm — try again.') }
    finally { setBusy(false) }
  }
  const dismiss = async () => {
    const reason = window.prompt('Why is this payment being dismissed? (e.g. not ours, a duplicate, recorded by hand)')
    if (!reason?.trim()) return
    try { await apiPost(`/payments/${id}/dismiss`, { reason }); onDone() } catch { onErr('Could not dismiss.') }
  }
  const reparse = async () => {
    setBusy(true)
    try { await apiPost(`/payments/${id}/reparse`); onDone() } catch { onErr('Could not re-read that advice.') }
    finally { setBusy(false) }
  }
  const sorted = (l: PayLine) => {
    const key = (l.rawInvoiceNo ?? '').replace(/\D/g, '').replace(/^0+/, '')
    const same = (t: Target) => (t.invoiceNo ?? '').replace(/_[A-Za-z]{1,3}$/, '').replace(/\D/g, '').replace(/^0+/, '') === key
    return [...targets].sort((a, b) => Number(same(b)) - Number(same(a)) || Number(b.remaining > tol(b.expected)) - Number(a.remaining > tol(a.expected)) || (b.date ?? '').localeCompare(a.date ?? ''))
  }
  const allPicked = p.lines.every(l => pick[l._id])

  return (
    <div className="mt-3 space-y-2">
      {p.status !== 'parked' && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10.5px] uppercase tracking-wide text-ink-faint">
              <th className="px-2 py-1">On the advice</th><th className="px-2 py-1 text-right">Bill</th><th className="px-2 py-1 text-right">Paid</th>
              <th className="px-2 py-1">Our invoice</th><th className="px-2 py-1 text-right" title="What the client should pay on it: its basis (invoice or GRN value) − 0.1% TDS − credit notes − what it has already paid">Expected</th>
              <th className="px-2 py-1 text-right" title="Still owed after this payment">Then owed</th>
            </tr></thead>
            <tbody>
              {p.lines.map(l => {
                const a = after(l)
                const sug = l.suggestedBy && pick[l._id] === String(l.invoice?.id ?? '') ? SUGGESTED[l.suggestedBy] : null
                const offer = a && a.remaining > tol(a.t.expected) ? cnSuggest(l, a.remaining) : []
                return (
                  <tr key={l._id} className="border-t border-line align-top">
                    <td className="px-2 py-1.5 whitespace-nowrap font-medium">{l.rawInvoiceNo ?? '—'}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-ink-soft">{inr(l.rawBillAmount)}{l.rawTds != null && <span className="block text-[10px]">TDS {inr(l.rawTds)}</span>}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{inr(l.amount)}</td>
                    <td className="px-2 py-1.5">
                      <select disabled={ro} value={pick[l._id] ?? ''} onChange={e => setPick(s => ({ ...s, [l._id]: e.target.value }))}
                        className="max-w-[22rem] rounded-lg border border-line bg-surface px-2 py-1 text-xs">
                        <option value="">— pick the invoice —</option>
                        {sorted(l).map(t => <option key={t.id} value={t.id}>{targetLabel(t)}</option>)}
                      </select>
                      {sug && <span className="ml-1.5" title={sug.title}><Badge tone={sug.tone}>{sug.label}</Badge></span>}
                      {a && (
                        <span className="mt-0.5 block text-[10.5px] text-ink-faint">
                          {a.t.basis === 'grn' ? `pays on GRN ${inr(a.t.basisValue)}` : `pays on invoice ${inr(a.t.invoiceValue)}`}
                          {' '}− TDS {inr(a.t.tds)}{a.t.creditNotes ? ` − credit notes ${inr(a.t.creditNotes)}` : ''}{a.t.paid ? ` − paid before ${inr(a.t.paid)}` : ''}
                          {a.t.grnShort > 0 && ` · GRN short ${inr(a.t.grnShort)}`}
                        </span>
                      )}
                      {(offer.length > 0 || cnPick[l._id]) && (
                        <label className="mt-1 flex items-center gap-1 text-[11px] text-ink-soft">
                          Deduction is credit note
                          <select disabled={ro} value={cnPick[l._id] ?? ''} onChange={e => setCnPick(s => ({ ...s, [l._id]: e.target.value }))} className="rounded border border-line bg-surface px-1 py-0.5 text-[11px]">
                            <option value="">—</option>
                            {(offer.length ? offer : cns.filter(c => c.id === cnPick[l._id])).map(c => <option key={c.id} value={c.id}>{c.number ?? 'CN'} {inr(c.amount)} (cites {c.appliesTo ?? '—'})</option>)}
                          </select>
                        </label>
                      )}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{a ? inr(a.t.remaining) : '—'}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums ${a && Math.abs(a.remaining) > tol(a.t.expected) ? 'text-warn font-semibold' : 'text-good'}`}>
                      {a ? (Math.abs(a.remaining) <= tol(a.t.expected) ? 'nil' : inr(a.remaining)) : '—'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {p.status !== 'parked' && (p.deductions?.length || p.deductionTotal) ? (
        <div className="rounded-lg border border-line bg-surface-alt px-3 py-2 text-xs text-ink-soft">
          <p className="font-semibold text-ink">The client set {p.deductions && p.deductions.length > 1 ? 'these notes' : 'a note'} off against this payment</p>
          {(p.deductions ?? []).map((d, i) => (
            <p key={i} className="tabular-nums">{d.ref ?? 'Note'}{d.date ? ` (${day(d.date)})` : ''}{d.description ? ` — ${d.description}` : ''}: −{inr(d.amount)}</p>
          ))}
          <p className="mt-1 tabular-nums">
            Invoices {inr(p.lines.reduce((s, l) => s + l.amount, 0))} − notes {inr(p.deductionTotal ?? (p.deductions ?? []).reduce((s, d) => s + d.amount, 0))} = paid {inr(p.amount)}.
            {' '}The invoices count as paid in full; the note is the client's deduction, kept here for the record.
          </p>
        </div>
      ) : null}
      {lineErr && <p className="text-xs text-bad">{lineErr}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!ro && p.status === 'awaiting' && <button type="button" disabled={busy || !allPicked} onClick={confirm}
          className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">{busy ? 'Saving…' : 'Confirm payment'}</button>}
        {!ro && p.status === 'parked' && <button type="button" disabled={busy} onClick={reparse} className="rounded-lg border border-line px-3 py-1.5 text-xs font-semibold hover:bg-surface-alt">Read again</button>}
        <button type="button" onClick={() => openPdf(p._id, onErr)} className="rounded-lg border border-line px-3 py-1.5 text-xs hover:bg-surface-alt">Open advice</button>
        {!ro && <button type="button" onClick={dismiss} className="ml-auto text-xs text-ink-faint hover:text-bad hover:underline">Dismiss…</button>}
      </div>
      {!ro && !allPicked && p.status === 'awaiting' && <p className="text-[11px] text-ink-faint">Pick an invoice for every line to confirm.</p>}
    </div>
  )
}

// ---- Firstclub credits off the bank statement (D11) --------------------------------------------------------

function BankCredits({ credits, loaded, onDone, onErr }: { credits: BankCredit[]; loaded: boolean; onDone: () => void; onErr: (m: string) => void }) {
  const ro = useReadOnly()
  const [targets, setTargets] = useState<Target[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [parts, setParts] = useState<{ target: string; amount: string }[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [lineErr, setLineErr] = useState('')
  useEffect(() => {
    if (!credits.length) return
    apiGet<{ targets: Target[] }>('/payments/targets?channel=firstclub').then(r => setTargets(r.targets)).catch(() => onErr('Could not load Firstclub invoices.'))
  }, [credits.length, onErr])
  const byId = useMemo(() => new Map(targets.map(t => [t.id, t])), [targets])
  const open_ = useMemo(() => [...targets].filter(t => t.remaining > tol(t.expected)).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '')), [targets])
  const key = (c: BankCredit) => `${c.statementId}|${c.utr ?? c.description}|${c.amount}`

  const send = async (c: BankCredit, lines: { target: string; amount: number }[]) => {
    setBusy(key(c)); setLineErr('')
    try {
      await apiPost('/payments/bank-credits/confirm', { credit: c, lines: lines.map(l => { const t = byId.get(l.target)!; return { invoice: { kind: t.kind, id: t.id }, amount: l.amount } }) })
      setOpen(null); onDone()
    } catch (e) { setLineErr(CONFIRM_ERR[apiErrorCode(e)] ?? 'Could not confirm — try again.') }
    finally { setBusy(null) }
  }

  if (loaded && !credits.length) return <Card className="p-4 text-sm text-ink-soft">No Firstclub credits waiting. They are read off committed bank statements — upload the latest one on Bank Statements (from the 1st of the month).</Card>
  return (
    <Card className="overflow-x-auto">
      <p className="p-3 text-xs text-ink-soft">Firstclub pays each invoice separately: its GRN value less 0.1% TDS. MFlow suggests the oldest open invoice the credit fits; check it before confirming.</p>
      <table className="w-full text-sm">
        <thead><tr className="text-left text-[10.5px] uppercase tracking-wide text-ink-faint">
          <th className="px-3 py-2">Credited</th><th className="px-3 py-2">UTR</th><th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2">Suggested invoice</th><th className="px-3 py-2"></th>
        </tr></thead>
        <tbody>
          {credits.map(c => {
            const k = key(c)
            return (
              <FragmentRow key={k}>
                <tr className="border-t border-line">
                  <td className="px-3 py-2 whitespace-nowrap">{day(c.date)}</td>
                  <td className="px-3 py-2 text-xs text-ink-soft" title={c.description}>{c.utr ?? c.description}</td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold">{inr(c.amount)}</td>
                  <td className="px-3 py-2">
                    {c.suggestion
                      ? <span>{c.suggestion.invoiceNo} <span className="text-xs text-ink-faint">· {day(c.suggestion.date)} · expected {inr(c.suggestion.expected)}{c.alternatives ? ` · ${c.alternatives} other${c.alternatives === 1 ? '' : 's'} fit` : ''}</span></span>
                      : <span className="text-xs text-warn">No open invoice fits this amount — split it by hand</span>}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-right">
                    {!ro && <>{c.suggestion && <button type="button" disabled={busy === k} onClick={() => send(c, [{ target: c.suggestion!.id, amount: c.amount }])}
                      className="rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-50">Confirm</button>}
                    <button type="button" onClick={() => { setOpen(o => o === k ? null : k); setParts([{ target: c.suggestion?.id ?? '', amount: String(c.amount) }]); setLineErr('') }}
                      className="ml-2 text-xs text-accent hover:underline">{open === k ? 'Close' : 'Pick / split'}</button></>}
                  </td>
                </tr>
                {open === k && (
                  <tr><td colSpan={5} className="border-t border-line bg-surface-alt/50 px-3 pb-3 pt-2">
                    {parts.map((pt, i) => (
                      <div key={i} className="mb-1 flex items-center gap-2">
                        <select value={pt.target} onChange={e => setParts(ps => ps.map((x, j) => j === i ? { ...x, target: e.target.value } : x))} className="max-w-[26rem] rounded-lg border border-line bg-surface px-2 py-1 text-xs">
                          <option value="">— pick the invoice —</option>
                          {open_.map(t => <option key={t.id} value={t.id}>{targetLabel(t)}</option>)}
                        </select>
                        <input value={pt.amount} onChange={e => setParts(ps => ps.map((x, j) => j === i ? { ...x, amount: e.target.value } : x))} inputMode="decimal" className="w-28 rounded-lg border border-line bg-surface px-2 py-1 text-right text-xs" />
                        {parts.length > 1 && <button type="button" onClick={() => setParts(ps => ps.filter((_, j) => j !== i))} className="text-xs text-ink-faint hover:text-bad">remove</button>}
                      </div>
                    ))}
                    <div className="mt-2 flex items-center gap-3">
                      <button type="button" onClick={() => setParts(ps => [...ps, { target: '', amount: '' }])} className="text-xs text-accent hover:underline">+ another invoice</button>
                      <span className="text-xs text-ink-soft">Parts {inr(parts.reduce((s, x) => s + (Number(x.amount) || 0), 0))} of {inr(c.amount)}</span>
                      <button type="button" disabled={busy === k || parts.some(x => !x.target || !(Number(x.amount) > 0))}
                        onClick={() => send(c, parts.map(x => ({ target: x.target, amount: Number(x.amount) })))}
                        className="ml-auto rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-white disabled:opacity-50">Confirm</button>
                    </div>
                    {lineErr && <p className="mt-1 text-xs text-bad">{lineErr}</p>}
                  </td></tr>
                )}
              </FragmentRow>
            )
          })}
        </tbody>
      </table>
      {lineErr && !open && <p className="p-3 text-xs text-bad">{lineErr}</p>}
    </Card>
  )
}
const FragmentRow = ({ children }: { children: React.ReactNode }) => <>{children}</>

// ---- confirmed payments (undo re-opens the receivables it settled) ----------------------------------------

function Confirmed({ rows, loaded, onDone, onErr }: { rows: Payment[]; loaded: boolean; onDone: () => void; onErr: (m: string) => void }) {
  const ro = useReadOnly()
  const [q, setQ] = useState('')
  const shown = rows.filter(p => !q.trim() || [p.utr, p.payerName, ...p.lines.map(l => l.invoice?.invoiceNo ?? l.rawInvoiceNo)].some(x => (x ?? '').toLowerCase().includes(q.trim().toLowerCase())))
  const undo = async (p: Payment) => {
    if (!window.confirm(`Undo the confirmed payment of ${inr(p.amount)} (UTR ${p.utr ?? '—'})? Its invoices go back to unpaid and it returns to "To confirm".`)) return
    try { await apiPost(`/payments/${p._id}/unconfirm`); onDone() } catch { onErr('Could not undo that payment.') }
  }
  return (
    <Card className="overflow-x-auto">
      <div className="p-3"><input value={q} onChange={e => setQ(e.target.value)} placeholder="Search UTR, payer or invoice no." className="w-72 rounded-lg border border-line bg-surface px-2 py-1 text-xs" /></div>
      <table className="w-full text-sm">
        <thead><tr className="text-left text-[10.5px] uppercase tracking-wide text-ink-faint">
          <th className="px-3 py-2">Paid on</th><th className="px-3 py-2">From</th><th className="px-3 py-2">UTR</th><th className="px-3 py-2 text-right">Amount</th>
          <th className="px-3 py-2">Invoices</th><th className="px-3 py-2">Confirmed</th><th className="px-3 py-2"></th>
        </tr></thead>
        <tbody>
          {shown.map(p => (
            <tr key={p._id} className="border-t border-line align-top">
              <td className="px-3 py-2 whitespace-nowrap">{day(p.paidOn)}</td>
              <td className="px-3 py-2">{p.payerName}<span className="block text-[10px] text-ink-faint">{SOURCE_LABEL[p.source]}</span></td>
              <td className="px-3 py-2 text-xs text-ink-soft">{p.utr ?? '—'}</td>
              <td className="px-3 py-2 text-right tabular-nums font-semibold">{inr(p.amount)}</td>
              <td className="px-3 py-2 text-xs">{p.lines.map(l => `${l.invoice?.invoiceNo ?? l.rawInvoiceNo ?? '—'} ${inr(l.amount)}`).join(' · ')}</td>
              <td className="px-3 py-2 text-xs text-ink-soft whitespace-nowrap">{p.confirmedByName ?? '—'}{p.confirmedAt ? ` · ${day(p.confirmedAt)}` : ''}</td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                {(p.source === 'zoho_advice' || p.source === 'eternal_advice') && <button type="button" onClick={() => openPdf(p._id, onErr)} className="text-xs text-accent hover:underline">Advice</button>}
                {!ro && p.source !== 'sheet' && <button type="button" onClick={() => undo(p)} className="ml-2 text-xs text-ink-faint hover:text-bad hover:underline">Undo</button>}
              </td>
            </tr>
          ))}
          {loaded && !shown.length && <tr><td colSpan={7} className="px-3 py-3 text-ink-soft">No confirmed payments{q ? ' match' : ' yet'}.</td></tr>}
        </tbody>
      </table>
    </Card>
  )
}
