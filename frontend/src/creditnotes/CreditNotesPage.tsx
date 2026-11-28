import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, apiPost, apiDownload, apiDownloadFile, apiPostDownloadFile, apiErrorCode } from '../api/client'
import { useAuth, useReadOnly } from '../auth/AuthContext'
import Card from '../ui/Card'
import Badge from '../ui/Badge'
import SegmentedControl from '../ui/SegmentedControl'

// Credit notes against client debit notes. A debit note arrives (email or upload), MFlow suggests which of our
// invoices it is about, a human confirms — only then is a CN/<fy>/<n> numbered and a PDF issued. Nothing is
// ever issued on its own (D2). plant_manager / ops_manager / accountant (D18); dismiss is plant_manager only.
// Spec: docs/superpowers/specs/2026-10-06-credit-note-automation-design.md

interface DnLine { description: string; packSizeGrams: number | null; clientSku: string | null; units: number; rate: number; amount: number }
interface Row {
  _id: string; status: 'parked' | 'awaiting_confirmation' | 'confirmed' | 'exported' | 'rejected'
  kind?: 'gst' | 'non_gst'   // non_gst: a promotion discount with no GST (FirstClub) — answered in the FCN series
  parkReason: string | null; clientGstin: string | null; clientName: string | null
  debitNote: {
    number: string | null; date: string | null; discrepancyType: string | null; grnNo: string | null; poNo: string | null
    claimedInvoiceNo: string | null; lines: DnLine[]; taxable: number | null; adjustment?: number | null; total: number | null
    appliedBills: { invoiceNo: string; billDate: string | null; amount: number }[]; source: 'inbound_email' | 'upload'; emailSubject: string | null
  }
  creditNoteNo: string | null; creditNoteDate: string | null; invoiceNo: string | null; invoiceDate: string | null
  totals?: { taxable: number; cgst: number; sgst: number; igst: number; adjustment?: number; total: number }
  confirmedByName: string | null; rejectReason: string | null; rejectedByName: string | null; createdAt: string
  firstExportedAt: string | null; exportCount: number
}
interface CandLine { clientSku: string | null; productLabel: string | null; hsn: string | null; units: number; unitSellPrice: number | null }
interface Check { dnIndex: number; challanLine: CandLine | null; rateOk: boolean | null; unitsOk: boolean | null }
// kind 'imported': an invoice made outside MFlow (the old invoice sheet) — `challanId` then holds its id.
interface Candidate { kind: 'challan' | 'imported'; challanId: string; invoiceNo: string | null; invoiceDate: string | null; poNumbers: string[]; via: ('invoice_no' | 'po_no' | 'manual')[]; checks: Check[] }
interface Detail {
  row: Row; candidates: Candidate[]; partyAddress: string | null
  suggestion: { challanId: string | null; suggestedBy: 'invoice_no' | 'po_no' | null }
  shortage: Record<string, { dispatched: number; accepted: number; short: number }> | null
}

const inr = (n: number | null | undefined) => n == null ? '—' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
// Debit-note dates are calendar days stored at UTC midnight; CN/invoice dates are instants shown in IST.
const calDay = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—'
const istDay = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—'

const PARK_TEXT: Record<string, string> = {
  sender_not_allowed: 'came from a sender not on the inbound allowlist — not read',
  no_pdf: 'the email had no PDF attached',
  subject_unrecognised: 'the email subject didn\'t match the expected debit-note format',
  company_identity_unset: 'our legal name / GSTIN is not set in Company Profile',
  recipient_not_us: 'doesn\'t appear to be addressed to our company',
  unknown_client: 'raised by a GSTIN we have never dispatched to',
  subject_number_mismatch: 'note number in the subject differs from the PDF',
  subject_issuer_mismatch: 'company in the subject differs from the PDF',
  no_note_number: 'no debit note number could be read',
  no_po_or_invoice: 'names neither a PO nor an invoice',
  exception: 'an unexpected error while reading it',
  purchase_return: 'it is a purchase RETURN — raise this credit note by hand and book the stock back in',
}
const parkText = (r: string | null) => !r ? '' : PARK_TEXT[r]
  ?? (r.startsWith('arithmetic:') ? 'its figures didn\'t add up on our read — likely a misread digit'
    : r.startsWith('not_a_debit_note:') ? 'the attachment doesn\'t look like a debit note' : r)
const CONFIRM_ERR: Record<string, string> = {
  invoice_no_missing: 'That dispatch has no invoice number yet — a credit note must cite the original invoice.',
  line_not_on_invoice: 'Not every debit-note item is on that invoice. Pick the invoice that carried them.',
  hsn_missing: 'An invoice line has no HSN code. For a sheet invoice, MFlow takes it from our last dispatch of that product to this client — there is none yet.',
  mixed_gst_rates: 'The debit note mixes tax rates — raise this one by hand.',
  no_tax: 'No tax rows were read from the debit note.',
  company_profile_incomplete: 'Company Profile needs legal name, GSTIN and billing address before a credit note can be issued.',
  not_awaiting: 'Someone else just acted on this — reload.',
  invoice_not_found: 'That invoice could not be found for this client.',
}
const INVOICE_NO_ERR: Record<string, string> = {
  invalid_invoice_no: 'Enter the invoice number as printed on our invoice, e.g. MS0750.',
  duplicate_invoice_no: 'That invoice number is already on another dispatch — check it.',
  invoice_no_already_set: 'That dispatch already has an invoice number — reload.',
  challan_not_candidate: 'That dispatch is not on this debit note\'s PO.',
  stale: 'That dispatch just changed — reload.',
  not_awaiting: 'Someone else just acted on this — reload.',
}
const viaLabel = (c: Candidate, po: string | null) => (c.via.includes('invoice_no') ? 'printed on the debit note'
  : c.via.includes('po_no') ? `${c.kind === 'imported' ? 'invoice' : 'dispatch'} on ${po ?? 'the PO'}` : 'picked by hand')
  + (c.kind === 'imported' ? ' · invoice sheet' : '')

type Tab = 'todo' | 'issued' | 'dismissed'

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}

export default function CreditNotesPage() {
  const { user } = useAuth()
  const ro = useReadOnly()
  const isPm = !!user?.roles.includes('plant_manager')
  const [tab, setTab] = useState<Tab>('todo')
  const [rows, setRows] = useState<Row[]>([])
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [uploadMsg, setUploadMsg] = useState('')
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    setErr('')
    try { setRows((await apiGet<{ rows: Row[] }>('/credit-notes')).rows) }
    catch { setErr('Could not load credit notes.') }
    finally { setLoaded(true) }
  }, [])
  useEffect(() => { load() }, [load])

  const todo = useMemo(() => rows.filter(r => r.status === 'awaiting_confirmation' || r.status === 'parked'), [rows])
  const issued = useMemo(() => rows.filter(r => r.status === 'confirmed' || r.status === 'exported'), [rows])
  const dismissed = useMemo(() => rows.filter(r => r.status === 'rejected'), [rows])
  const neverExported = issued.filter(r => r.status === 'confirmed').length

  const onUpload = async (f: File | undefined) => {
    if (!f) return
    setUploading(true); setUploadMsg('')
    try {
      const out = await apiPost<{ status: string; reason: string; number?: string; id?: string }>('/credit-notes/upload', { dataBase64: await readBase64(f) })
      setUploadMsg(out.status === 'awaiting_confirmation' ? `${out.number} read — awaiting confirmation below.`
        : out.status === 'parked' ? `${out.number ?? 'Debit note'} parked: ${parkText(out.reason)}.`
        : out.reason === 'duplicate_number' || out.reason === 'duplicate_file' ? `${out.number ?? 'This debit note'} is already here.`
        : `Not filed (${out.reason}).`)
      await load(); setTab('todo'); if (out.id) setOpen(out.id)
    } catch { setUploadMsg('Could not read that file. Is it the debit note PDF?') }
    finally { setUploading(false); if (fileRef.current) fileRef.current.value = '' }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">Credit Notes</h1>
          <p className="text-sm text-ink-soft">Every client debit note needs a credit note from us — until then we pay output GST on goods they didn't accept. A debit note with no GST (a promotion discount) gets a non-GST credit note, numbered FCN/….</p>
        </div>
        <div className="flex items-center gap-2">
          <input ref={fileRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={e => onUpload(e.target.files?.[0])} />
          {!ro && <button onClick={() => fileRef.current?.click()} disabled={uploading}
            className="rounded-lg border border-accent bg-accent-soft px-3 py-1.5 text-sm text-accent disabled:opacity-40">
            {uploading ? 'Reading…' : 'Upload a debit note'}
          </button>}
        </div>
      </div>
      {uploadMsg && <p className="text-sm text-ink-soft">{uploadMsg}</p>}

      <SegmentedControl
        value={tab} onChange={v => setTab(v as Tab)}
        options={[
          { value: 'todo', label: `To confirm${todo.length ? ` (${todo.length})` : ''}` },
          { value: 'issued', label: `Issued${neverExported ? ` · ${neverExported} not sent to CA` : ''}` },
          { value: 'dismissed', label: 'Dismissed' },
        ]}
      />

      {err && <p className="text-sm text-bad">{err}</p>}
      {!loaded ? <p className="text-sm text-ink-faint">Loading…</p> : tab === 'todo' ? (
        todo.length === 0 ? <Card className="p-6 text-sm text-ink-faint">Nothing waiting. New debit notes appear here as they arrive.</Card> : (
          <div className="space-y-2">
            {todo.map(r => (
              <Card key={r._id} className="overflow-hidden">
                <button onClick={() => setOpen(open === r._id ? null : r._id)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 p-3 text-left text-sm">
                  <span className="font-semibold">{r.debitNote.number ?? '(unread)'}</span>
                  {r.kind === 'non_gst' && <Badge tone="neutral">no GST</Badge>}
                  <span className="text-ink-soft">{calDay(r.debitNote.date)}</span>
                  <span>{r.clientName ?? '—'}</span>
                  {r.debitNote.poNo && <span className="text-ink-soft">PO {r.debitNote.poNo}</span>}
                  <span className="text-ink-soft">{r.debitNote.lines.reduce((s, l) => s + l.units, 0) || '—'} pcs · {inr(r.debitNote.total)}</span>
                  {r.debitNote.discrepancyType && <span className="text-xs text-ink-faint">{r.debitNote.discrepancyType}</span>}
                  <span className="ml-auto">{r.status === 'parked' ? <Badge tone="warn">parked</Badge> : <Badge tone="neutral">to confirm</Badge>}</span>
                </button>
                {r.status === 'parked' && <p className="px-3 pb-2 text-xs text-warn">Parked: {parkText(r.parkReason)}</p>}
                {open === r._id && <DetailPanel id={r._id} isPm={isPm} onDone={async () => { setOpen(null); await load() }} />}
              </Card>
            ))}
          </div>
        )
      ) : tab === 'issued' ? (
        <IssuedPanel issued={issued} onExported={load} />
      ) : (
        <Card className="divide-y divide-line">
          {dismissed.map(r => (
            <div key={r._id} className="p-3 text-sm">
              <span className="font-semibold">{r.debitNote.number ?? '(unread)'}</span> <span className="text-ink-soft">{r.clientName} · {inr(r.debitNote.total)}</span>
              <p className="text-xs text-ink-soft">Dismissed by {r.rejectedByName || 'plant manager'}: {r.rejectReason}</p>
            </div>
          ))}
          {dismissed.length === 0 && <p className="p-4 text-sm text-ink-faint">Nothing dismissed.</p>}
        </Card>
      )}
    </div>
  )
}

function DetailPanel({ id, isPm, onDone }: { id: string; isPm: boolean; onDone: () => Promise<void> }) {
  const ro = useReadOnly()
  const [d, setD] = useState<Detail | null>(null)
  const [extra, setExtra] = useState<Candidate[] | null>(null)
  const [pick, setPick] = useState<string | null>(null)
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [typed, setTyped] = useState<Record<string, string>>({})

  useEffect(() => {
    apiGet<Detail>(`/credit-notes/${id}`).then(r => { setD(r); setPick(r.suggestion.challanId); setAddress(r.partyAddress ?? '') })
      .catch(() => setMsg('Could not load this debit note.'))
  }, [id])
  if (!d) return <p className="border-t border-line p-3 text-sm text-ink-faint">{msg || 'Loading…'}</p>

  const { row } = d
  const dn = row.debitNote
  if (row.kind === 'non_gst' && row.status === 'awaiting_confirmation') return <NonGstPanel id={id} row={row} isPm={isPm} onDone={onDone} />
  const all = [...d.candidates, ...(extra ?? []).filter(e => !d.candidates.some(c => c.challanId === e.challanId))]
  const chosen = all.find(c => c.challanId === pick) ?? null
  const canConfirm = row.status === 'awaiting_confirmation' && !!chosen?.invoiceNo && chosen.checks.every(k => k.challanLine)
  const rateBad = chosen?.checks.some(k => k.rateOk === false)

  // Our shortage vs their claim (D8) — show, never gate. Value compared ex-GST at their rate, ₹1 tolerance.
  const ourShort = (l: DnLine, k?: Check) => {
    const sku = k?.challanLine?.clientSku ?? l.clientSku
    return sku && d.shortage ? d.shortage[sku]?.short ?? null : null
  }
  const ourValue = dn.lines.reduce<number | null>((s, l, i) => { const u = ourShort(l, chosen?.checks[i]); return s == null || u == null ? null : s + u * l.rate }, 0)
  const valueOk = ourValue != null && dn.taxable != null && Math.abs(ourValue - dn.taxable) <= 1

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setMsg('')
    try { await fn(); await onDone() }
    catch (e) { const c = apiErrorCode(e); setMsg(CONFIRM_ERR[c] ?? `Failed (${c || 'error'}).`) }
    finally { setBusy(false) }
  }
  const confirm = () => act(() => apiPost(`/credit-notes/${id}/confirm`, {
    ...(chosen?.kind === 'imported' ? { importedInvoiceId: pick } : { challanId: pick }), partyAddress: address.trim() || undefined }))
  const dismiss = () => {
    const reason = window.prompt('Dismiss — no credit note will be raised against this debit note. Why?')
    if (reason?.trim()) act(() => apiPost(`/credit-notes/${id}/dismiss`, { reason: reason.trim() }))
  }
  const reparse = () => act(() => apiPost(`/credit-notes/${id}/reparse`))
  // The original dispatch has no invoice number in MFlow yet: save the typed one onto it, then re-read the
  // candidates so this one carries it (and stays picked). Confirm is still a separate, deliberate click.
  const saveInvoiceNo = async (challanId: string) => {
    setBusy(true); setMsg('')
    try {
      await apiPost(`/credit-notes/${id}/invoice-no`, { challanId, invoiceNo: (typed[challanId] ?? '').trim() })
      const r = await apiGet<Detail>(`/credit-notes/${id}`)
      setD(r); setExtra(null); setPick(challanId)
    } catch (e) { const c = apiErrorCode(e); setMsg(INVOICE_NO_ERR[c] ?? `Could not save the invoice number (${c || 'error'}).`) }
    finally { setBusy(false) }
  }

  return (
    <div className="space-y-4 border-t border-line p-3 text-sm">
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-ink-soft">
        {dn.grnNo && <span>GRN {dn.grnNo}</span>}
        <span>Their deduction applied to {dn.appliedBills.map(b => `${b.invoiceNo} (${inr(b.amount)})`).join(', ') || '—'}</span>
        <span>{dn.source === 'upload' ? 'Uploaded' : `Email: ${dn.emailSubject ?? ''}`}</span>
        <button className="text-accent underline" onClick={() => apiDownload(`/credit-notes/${id}/debit-note.pdf`)}>View debit note PDF</button>
      </div>

      {row.status === 'parked' ? (
        <div className="space-y-2">
          <p className="text-warn">Parked because {parkText(row.parkReason)}. Check the PDF; if it is a genuine debit note to us, re-read it, or upload a corrected copy from the top of the page.</p>
          {!ro && <div className="flex gap-2">
            <button onClick={reparse} disabled={busy} className="rounded-lg border border-accent bg-accent-soft px-3 py-1.5 text-accent disabled:opacity-40">Re-read it</button>
            {isPm && <button onClick={dismiss} disabled={busy} className="rounded-lg border border-line px-3 py-1.5 text-ink-soft disabled:opacity-40">Dismiss…</button>}
          </div>}
        </div>
      ) : (
        <>
          <div>
            <p className="mb-1 font-semibold">Against which of our invoices?</p>
            {d.suggestion.challanId && <p className="mb-2 text-xs text-ink-soft">Suggested from the {d.suggestion.suggestedBy === 'invoice_no' ? 'invoice number printed on the debit note' : `PO ${dn.poNo} and matching prices`} — check it.</p>}
            {!d.suggestion.challanId && <p className="mb-2 text-xs text-warn">No confident suggestion — pick the invoice that carried these items.</p>}
            <div className="space-y-1">
              {all.map(c => (
                <label key={c.challanId} className={`flex flex-wrap items-center gap-x-3 rounded-lg border px-3 py-2 ${pick === c.challanId ? 'border-accent bg-accent-soft' : 'border-line'}`}>
                  <input type="radio" name={`inv-${id}`} checked={pick === c.challanId} onChange={() => setPick(c.challanId)} />
                  <b>{c.invoiceNo ?? 'no invoice no.'}</b>
                  <span className="text-ink-soft">{istDay(c.invoiceDate)}</span>
                  <span className="text-xs text-ink-faint">{viaLabel(c, dn.poNo)}</span>
                  {c.challanId === d.suggestion.challanId && <Badge tone="good">suggested</Badge>}
                  {!ro && !c.invoiceNo && (
                    <span className="flex items-center gap-1">
                      <input value={typed[c.challanId] ?? ''} onChange={e => setTyped(t => ({ ...t, [c.challanId]: e.target.value }))}
                        placeholder="Invoice no., e.g. MS0750" maxLength={32} aria-label="Invoice number for this dispatch"
                        className="w-44 rounded border border-line px-2 py-0.5 text-sm" />
                      <button type="button" disabled={busy || !(typed[c.challanId] ?? '').trim()} onClick={() => saveInvoiceNo(c.challanId)}
                        className="rounded border border-accent bg-accent-soft px-2 py-0.5 text-xs text-accent disabled:opacity-40">Save invoice no.</button>
                      <span className="text-xs text-ink-faint">no invoice number in MFlow yet</span>
                    </span>
                  )}
                </label>
              ))}
              {all.length === 0 && <p className="text-xs text-ink-faint">No dispatch found on PO {dn.poNo ?? '—'}.</p>}
            </div>
            {extra == null && <button className="mt-1 text-xs text-accent underline" onClick={() => apiGet<{ candidates: Candidate[] }>(`/credit-notes/${id}/invoices`).then(r => setExtra(r.candidates)).catch(() => setMsg('Could not load invoices.'))}>Show all invoices for this client</button>}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-left text-ink-soft"><tr><th className="p-1">Item (their debit note)</th><th className="p-1 text-right">They credit</th><th className="p-1 text-right">Their rate</th><th className="p-1 text-right">Our invoice rate</th><th className="p-1 text-right">Our shortage on PO</th><th className="p-1 text-right">Amount</th></tr></thead>
              <tbody>
                {dn.lines.map((l, i) => {
                  const k = chosen?.checks[i]
                  const short = ourShort(l, k)
                  return (
                    <tr key={i} className="border-t border-line">
                      <td className="p-1">{k?.challanLine?.productLabel ?? l.description}{chosen && !k?.challanLine && <span className="ml-1 text-bad">— not on this invoice</span>}</td>
                      <td className="p-1 text-right">{l.units}</td>
                      <td className="p-1 text-right">{l.rate}</td>
                      <td className={`p-1 text-right ${k?.rateOk === false ? 'font-bold text-bad' : ''}`}>{k?.challanLine?.unitSellPrice ?? '—'}{k?.rateOk === true && ' ✓'}</td>
                      <td className={`p-1 text-right ${short != null && short !== l.units ? 'text-warn' : ''}`}>{short ?? '—'}</td>
                      <td className="p-1 text-right">{inr(l.amount)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="mt-1 text-xs text-ink-soft">
              Taxable {inr(dn.taxable)} · credit total {inr(dn.total)} ·{' '}
              {ourValue == null ? 'no GRN on file to compare against' : valueOk ? <span className="text-good">matches our shortage ✓</span> : <span className="text-warn">our shortage values at {inr(ourValue)} — differs</span>}
            </p>
            {chosen?.kind === 'imported' && <p className="mt-1 text-xs text-ink-soft">{chosen.invoiceNo} was made outside MFlow (invoice sheet), so there are no invoice lines to check their rate and units against — check them on the invoice. Product names and HSN come from our last dispatch of each product.</p>}
            {rateBad && <p className="mt-1 font-semibold text-bad">Their rate differs from this invoice's price. The debit note rate always equals the invoice price — this is probably the wrong invoice.</p>}
          </div>

          <div>
            <label className="mb-1 block text-xs text-ink-soft">{row.clientName}'s registered address (printed on the credit note — correct it if needed)</label>
            <textarea value={address} onChange={e => setAddress(e.target.value)} readOnly={ro} rows={2} className="w-full rounded-lg border border-line px-3 py-1.5 text-sm" />
          </div>

          {!ro && <div className="flex flex-wrap items-center gap-2">
            <button onClick={confirm} disabled={busy || !canConfirm} className="rounded-lg bg-accent px-4 py-1.5 font-semibold text-white disabled:opacity-40">
              {busy ? 'Working…' : `Confirm & issue credit note${chosen?.invoiceNo ? ` against ${chosen.invoiceNo}` : ''}`}
            </button>
            {isPm && <button onClick={dismiss} disabled={busy} className="rounded-lg border border-line px-3 py-1.5 text-ink-soft disabled:opacity-40">Dismiss…</button>}
            {!canConfirm && <span className="text-xs text-ink-faint">{!chosen ? 'Pick an invoice.' : !chosen.invoiceNo ? 'Enter and save that dispatch\'s invoice number first.' : 'Every item must be on the chosen invoice.'}</span>}
          </div>}
        </>
      )}
      {msg && <p className="text-bad">{msg}</p>}
    </div>
  )
}

// A non-GST debit note (FirstClub's promotion discount): no PO, no invoice named, no GST. The confirmer types the
// invoice the client took it off; MFlow finds it and says whether that invoice's payment is short by about this
// much. The check is advice — the payment may not have come in yet — so it never blocks the confirm.
interface InvoiceCheck {
  invoiceNo: string; invoiceDate: string | null; clientGstin: string; customer: string | null; invoiceValue: number | null; grnValue: number | null
  expected: number | null; paid: number | null; shortBy: number | null
  fit: 'fits' | 'no_payment' | 'paid_in_full' | 'differs' | 'not_tracked'
}
const FIT_TEXT: Record<InvoiceCheck['fit'], (c: InvoiceCheck, total: number | null) => string> = {
  fits: (c, t) => `Fits: its payment came in ${inr(c.shortBy)} short, which is this note's ${inr(t)}.`,
  no_payment: () => 'No payment recorded on this invoice yet. If they take the deduction from it, it will show as paid once the payment comes in.',
  paid_in_full: () => 'This invoice is already paid in full, so the deduction does not seem to have come off it. Check the invoice number.',
  differs: (c, t) => `Its payment is ${inr(c.shortBy)} short, not this note's ${inr(t)}. Check the invoice number.`,
  not_tracked: () => 'Found, but it is older than payment tracking (1 Sep 2026), so its payment cannot be checked.',
}
function NonGstPanel({ id, row, isPm, onDone }: { id: string; row: Row; isPm: boolean; onDone: () => Promise<void> }) {
  const ro = useReadOnly()
  const dn = row.debitNote
  const [typed, setTyped] = useState('')
  const [check, setCheck] = useState<InvoiceCheck | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const run = async () => {
    setBusy(true); setMsg(''); setCheck(null)
    try { setCheck((await apiGet<{ invoice: InvoiceCheck }>(`/credit-notes/${id}/check-invoice?invoiceNo=${encodeURIComponent(typed.trim())}`)).invoice) }
    catch (e) { setMsg(apiErrorCode(e) === 'invoice_not_found' ? `No invoice ${typed.trim()} for ${row.clientName ?? 'this client'} (any of its GST registrations) in MFlow.` : 'Could not check that invoice.') }
    finally { setBusy(false) }
  }
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setMsg('')
    try { await fn(); await onDone() }
    catch (e) { const c = apiErrorCode(e); setMsg(CONFIRM_ERR[c] ?? `Failed (${c || 'error'}).`) }
    finally { setBusy(false) }
  }
  const confirm = () => check && act(() => apiPost(`/credit-notes/${id}/confirm`, { invoiceNo: check.invoiceNo }))
  const dismiss = () => {
    const reason = window.prompt('Dismiss — no credit note will be raised against this debit note. Why?')
    if (reason?.trim()) act(() => apiPost(`/credit-notes/${id}/dismiss`, { reason: reason.trim() }))
  }
  const tone = check?.fit === 'fits' ? 'text-good' : check?.fit === 'no_payment' || check?.fit === 'not_tracked' ? 'text-ink-soft' : 'text-warn'
  return (
    <div className="space-y-4 border-t border-line p-3 text-sm">
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-ink-soft">
        <span>No GST on it, and it names no PO or invoice: the client takes it off a payment.</span>
        <span>{dn.source === 'upload' ? 'Uploaded' : `Email: ${dn.emailSubject ?? ''}`}</span>
        <button className="text-accent underline" onClick={() => apiDownload(`/credit-notes/${id}/debit-note.pdf`)}>View debit note PDF</button>
      </div>
      <table className="w-full text-xs">
        <thead className="text-left text-ink-soft"><tr><th className="p-1">Item</th><th className="p-1 text-right">Qty</th><th className="p-1 text-right">Rate</th><th className="p-1 text-right">Amount</th></tr></thead>
        <tbody>
          {dn.lines.map((l, i) => (
            <tr key={i} className="border-t border-line"><td className="p-1">{l.description}</td><td className="p-1 text-right">{l.units}</td><td className="p-1 text-right">{l.rate}</td><td className="p-1 text-right">{inr(l.amount)}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-ink-soft">Sub total {inr(dn.taxable)}{dn.adjustment ? ` · adjustment ${inr(dn.adjustment)}` : ''} · <b className="text-ink">total {inr(dn.total)}</b></p>
      {!ro && (
        <div className="space-y-2">
          <p className="font-semibold">Which invoice's payment did they take it off?</p>
          <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); if (typed.trim()) void run() }}>
            <input value={typed} onChange={e => { setTyped(e.target.value); setCheck(null) }} placeholder="Invoice no., e.g. MS1154" maxLength={32}
              aria-label="Invoice the deduction came off" className="w-48 rounded border border-line px-2 py-1 text-sm" />
            <button type="submit" disabled={busy || !typed.trim()} className="rounded-lg border border-accent bg-accent-soft px-3 py-1 text-accent disabled:opacity-40">Check</button>
          </form>
          {check && (
            <div className="rounded-lg border border-line p-2 text-xs">
              <p><b>{check.invoiceNo}</b> · {check.invoiceDate ? calDay(`${check.invoiceDate}T00:00:00Z`) : '—'}
                {check.clientGstin !== row.clientGstin && <> · <b>{check.customer ?? check.clientGstin}</b> (same company, other GST registration)</>}
                {check.invoiceValue != null && <> · invoice {inr(check.invoiceValue)}</>}{check.grnValue != null && <> · GRN {inr(check.grnValue)}</>}
                {check.paid != null && <> · paid {inr(check.paid)} of {inr(check.expected)} expected</>}</p>
              <p className={`mt-1 ${tone}`}>{FIT_TEXT[check.fit](check, dn.total)}</p>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={confirm} disabled={busy || !check} className="rounded-lg bg-accent px-4 py-1.5 font-semibold text-white disabled:opacity-40">
              {busy ? 'Working…' : `Issue non-GST credit note${check ? ` against ${check.invoiceNo}` : ''}`}
            </button>
            {isPm && <button onClick={dismiss} disabled={busy} className="rounded-lg border border-line px-3 py-1.5 text-ink-soft disabled:opacity-40">Dismiss…</button>}
            {!check && <span className="text-xs text-ink-faint">Enter the invoice number and check it first.</span>}
          </div>
        </div>
      )}
      {msg && <p className="text-bad">{msg}</p>}
    </div>
  )
}

// IST calendar day of an instant as YYYY-MM-DD (en-CA formats that way) — the unit the export range is in.
const istYmd = (s: string | null) => s ? new Date(s).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : ''
function monthRange(offset: number): { from: string; to: string } {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }))
  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1)
  const last = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0)
  const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return { from: ymd(first), to: ymd(last) }
}
const EXPORT_ERR: Record<string, string> = {
  invalid_range: 'Pick a valid date range.',
  nothing_selected: 'Select at least one credit note.',
  selection_out_of_range: 'The list changed — reload and try again.',
}

// Issued credit notes + the CA hand-off (D14–D16). The range is over the CREDIT NOTE date — the GST period it
// is reported in. Every row in range is included unless unticked; the zip and its schedule cover exactly the
// ticked set. A row's FIRST export locks it. "Not sent to CA" lists every issued-never-exported note regardless
// of range: excluding a row must never let it quietly fall out of a filing.
function IssuedPanel({ issued, onExported }: { issued: Row[]; onExported: () => Promise<void> }) {
  const [range, setRange] = useState(() => monthRange(-1))
  const [view, setView] = useState<'range' | 'never'>('range')
  const [excluded, setExcluded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const inRange = useMemo(() => issued.filter(r => { const d = istYmd(r.creditNoteDate); return d >= range.from && d <= range.to }), [issued, range])
  const never = useMemo(() => issued.filter(r => r.status === 'confirmed'), [issued])
  const shown = view === 'never' ? never : inRange
  const selected = inRange.filter(r => !excluded.has(r._id))
  const firstTime = selected.filter(r => r.status === 'confirmed').length
  const sum = (rs: Row[]) => rs.reduce((s, r) => ({ taxable: s.taxable + (r.totals?.taxable ?? 0), tax: s.tax + (r.totals ? r.totals.cgst + r.totals.sgst + r.totals.igst : 0), total: s.total + (r.totals?.total ?? 0) }), { taxable: 0, tax: 0, total: 0 })
  const tot = sum(view === 'never' ? never : selected)

  const toggle = (id: string) => setExcluded(x => { const n = new Set(x); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const doExport = async () => {
    if (!selected.length) return
    if (firstTime && !window.confirm(`${firstTime} credit note${firstTime === 1 ? '' : 's'} will be sent for the first time and locked — they can't be changed after this. Continue?`)) return
    setBusy(true); setMsg('')
    try {
      await apiPostDownloadFile('/credit-notes/export', { from: range.from, to: range.to, ids: selected.map(r => r._id) }, 'credit-notes.zip')
      setMsg(`Exported ${selected.length} credit note${selected.length === 1 ? '' : 's'}${excluded.size ? ` (${inRange.length - selected.length} left out — they stay under "Not sent to CA")` : ''}.`)
      await onExported()
    } catch (e) { setMsg(EXPORT_ERR[apiErrorCode(e)] ?? 'Export failed — try again.') }
    finally { setBusy(false) }
  }

  return (
    <Card className="overflow-x-auto">
      <div className="flex flex-wrap items-end gap-3 border-b border-line p-3 text-sm">
        <SegmentedControl value={view} onChange={v => setView(v)} options={[
          { value: 'range', label: 'By credit-note date' },
          { value: 'never', label: `Not sent to CA (${never.length})` },
        ]} />
        {view === 'range' && <>
          <label className="text-xs text-ink-soft">From <input type="date" value={range.from} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} className="ml-1 rounded border border-line px-2 py-1 text-sm" /></label>
          <label className="text-xs text-ink-soft">To <input type="date" value={range.to} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} className="ml-1 rounded border border-line px-2 py-1 text-sm" /></label>
          <button className="text-xs text-accent underline" onClick={() => setRange(monthRange(-1))}>Last month</button>
          <button className="text-xs text-accent underline" onClick={() => setRange(monthRange(0))}>This month</button>
          <button onClick={doExport} disabled={busy || !selected.length}
            className="ml-auto rounded-lg bg-accent px-4 py-1.5 font-semibold text-white disabled:opacity-40">
            {busy ? 'Building…' : `Export ${selected.length} for the CA`}
          </button>
        </>}
      </div>
      <div className="flex flex-wrap gap-6 border-b border-line p-3 text-sm">
        <span><span className="text-ink-soft">{view === 'never' ? 'Not sent' : 'Selected'}</span> <b>{view === 'never' ? never.length : selected.length}</b></span>
        <span><span className="text-ink-soft">Taxable</span> <b>{inr(tot.taxable)}</b></span>
        <span><span className="text-ink-soft">GST</span> <b>{inr(tot.tax)}</b></span>
        <span><span className="text-ink-soft">Total</span> <b>{inr(tot.total)}</b></span>
        {view === 'range' && firstTime > 0 && <span className="text-warn">{firstTime} will lock on export</span>}
      </div>
      {msg && <p className="border-b border-line p-3 text-sm text-ink-soft">{msg}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-ink-soft">
          <tr>{view === 'range' && <th className="p-2" />}<th className="p-2">Credit note</th><th className="p-2">Date</th><th className="p-2">Against invoice</th><th className="p-2">Debit note</th><th className="p-2">Customer</th><th className="p-2 text-right">Taxable</th><th className="p-2 text-right">GST</th><th className="p-2 text-right">Total</th><th className="p-2">Sent to CA</th><th className="p-2" /></tr>
        </thead>
        <tbody>
          {shown.map(r => (
            <tr key={r._id} className={`border-t border-line ${view === 'range' && excluded.has(r._id) ? 'opacity-50' : ''}`}>
              {view === 'range' && <td className="p-2"><input type="checkbox" checked={!excluded.has(r._id)} onChange={() => toggle(r._id)} aria-label={`Include ${r.creditNoteNo}`} /></td>}
              <td className="p-2 font-semibold">{r.creditNoteNo}</td>
              <td className="p-2">{istDay(r.creditNoteDate)}</td>
              <td className="p-2">{r.invoiceNo} <span className="text-xs text-ink-faint">{istDay(r.invoiceDate)}</span></td>
              <td className="p-2">{r.debitNote.number}</td>
              <td className="p-2">{r.clientName}</td>
              <td className="p-2 text-right">{inr(r.totals?.taxable)}</td>
              <td className="p-2 text-right">{r.kind === 'non_gst' ? <span className="text-xs text-ink-faint">no GST</span> : inr(r.totals ? r.totals.cgst + r.totals.sgst + r.totals.igst : null)}</td>
              <td className="p-2 text-right">{inr(r.totals?.total)}</td>
              <td className="p-2">{r.firstExportedAt ? <Badge tone="good">{istDay(r.firstExportedAt)}{r.exportCount > 1 ? ` ×${r.exportCount}` : ''}</Badge> : <Badge tone="warn">not yet</Badge>}</td>
              <td className="p-2 text-right"><button className="text-accent underline" onClick={() => apiDownloadFile(`/credit-notes/${r._id}/credit-note.pdf`, 'credit-note.pdf')}>PDF</button></td>
            </tr>
          ))}
          {shown.length === 0 && <tr><td colSpan={11} className="p-4 text-ink-faint">{view === 'never' ? 'Every issued credit note has been sent to the CA.' : 'No credit notes dated in this range.'}</td></tr>}
        </tbody>
      </table>
    </Card>
  )
}
