import { useEffect, useState, useCallback } from 'react'
import { Wallet, Plus, Trash2, ChevronLeft } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import { uploadPhoto } from '../photos/uploadPhoto'

// Business expenses behind a single role-adaptive "Expenses" nav link. A plant_manager
// gets the verification queue + history; a supervisor/manager gets their own log form + history. The
// money already left the business account, so there is NO approval-before-payment and no "mark paid" —
// logging it just needs a photo and a verifier's confirmation. ₹ shown is either the caller's own
// (logger view) or the plant_manager's remit — no ₹-visibility breach.

type Status = 'draft' | 'logged' | 'needs_info' | 'verified' | 'rejected' | 'withdrawn'
interface Receipt { url: string }
interface Line {
  categoryKey: string; categoryLabel: string; description: string; amount: number
  expenseDate: string; receipts: Receipt[]; noReceipt: boolean; noReceiptReason: string
}
interface HistoryEvent { event: string; byName: string; at: string; note: string }
interface Expense {
  _id: string; status: Status; loggedByName: string; payee: string; purpose: string; paidVia: string
  paymentTiming: 'paid' | 'due'; dueDate?: string | null; paidDate?: string | null
  clientName?: string; clientGstin?: string
  total: number; lines: Line[]; history: HistoryEvent[]; sendBackReason: string; rejectReason: string
  decidedByName?: string; decidedAt?: string; createdAt: string; updatedAt: string
}
interface Category { key: string; label: string }
interface ClientRow { clientGstin: string; clientName: string; shortName?: string }

const rupees = (n: number) => `₹${Math.round((n || 0)).toLocaleString('en-IN')}`
const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—'
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

const LOGGER_ROLES = ['plant_manager', 'accountant', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor']
const MONEY_ROLES = ['plant_manager', 'accountant']
const PAID_VIA: { value: string; label: string }[] = [
  { value: '', label: '— how paid —' }, { value: 'cash', label: 'Cash / petty cash' },
  { value: 'bank', label: 'Bank transfer' }, { value: 'upi', label: 'UPI' },
  { value: 'card', label: 'Card' }, { value: 'other', label: 'Other' },
]
const paidViaLabel = (v: string) => PAID_VIA.find(p => p.value === v)?.label

const STATUS_PILL: Record<Status, string> = {
  draft: 'bg-gray-100 text-gray-600',
  logged: 'bg-blue-100 text-blue-700',
  needs_info: 'bg-amber-100 text-amber-700',
  verified: 'bg-emerald-100 text-emerald-700',
  rejected: 'bg-rose-100 text-rose-700',
  withdrawn: 'bg-gray-100 text-gray-400',
}
const STATUS_LABEL: Record<Status, string> = {
  draft: 'Draft', logged: 'Awaiting verification', needs_info: 'Needs changes',
  verified: 'Verified', rejected: 'Rejected', withdrawn: 'Withdrawn',
}
const EVENT_LABEL: Record<string, string> = {
  logged: 'Logged', sent_back: 'Sent back', resubmitted: 'Resubmitted',
  verified: 'Verified', rejected: 'Rejected', withdrawn: 'Withdrawn',
}

export default function ExpensesPage() {
  const { user } = useAuth()
  // Money roles (plant_manager + accountant) get the verify queue + recurring "expected this month",
  // with full verify/reject/mark-paid power. analyst (2026-08-19) sees the same queue — an expense is
  // money OUT, which analyst's income/expense split shows — and, like any other logger role, can add
  // their own (2026-08-19); analyst just never gets verify/reject/mark-paid power.
  const roles = user?.roles ?? []
  const isMoney = roles.some(r => MONEY_ROLES.includes(r))
  const isAnalyst = roles.includes('analyst')
  const canLog = roles.some(r => LOGGER_ROLES.includes(r))
  if (isMoney || isAnalyst) return <VerifyQueueView canManage={isMoney} canAdd={canLog} />
  return <MyExpensesView />
}

function StatusPill({ status }: { status: Status }) {
  return <span className={`text-[11px] px-1.5 py-0.5 rounded-full whitespace-nowrap ${STATUS_PILL[status]}`}>{STATUS_LABEL[status]}</span>
}

function MetaLine({ exp }: { exp: Expense }) {
  const bits = [exp.payee && `Paid to ${exp.payee}`, exp.paidVia && paidViaLabel(exp.paidVia), exp.purpose].filter(Boolean)
  if (!bits.length) return null
  return <div className="text-xs text-gray-500 mt-1">{bits.join(' · ')}</div>
}

function LineList({ lines }: { lines: Line[] }) {
  return (
    <div className="space-y-2">
      {lines.map((l, i) => (
        <div key={i} className="border border-gray-100 rounded-lg p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-medium">{l.categoryLabel}</div>
            <div className="text-sm font-bold tabular-nums">{rupees(l.amount)}</div>
          </div>
          <div className="text-xs text-gray-400">{fmtDate(l.expenseDate)}{l.description ? ` · ${l.description}` : ''}</div>
          {l.receipts.length > 0 && (
            <div className="flex gap-1.5 mt-2">
              {l.receipts.map((r, j) => (
                <a key={j} href={r.url} target="_blank" rel="noreferrer" className="shrink-0">
                  <img src={r.url} alt="receipt" className="h-12 w-12 rounded object-cover border border-gray-200" />
                </a>
              ))}
            </div>
          )}
          {l.noReceipt && <div className="text-xs text-amber-600 mt-1">No receipt — {l.noReceiptReason}</div>}
        </div>
      ))}
    </div>
  )
}

function History({ history }: { history: HistoryEvent[] }) {
  if (!history.length) return null
  return (
    <div className="mt-3 border-t border-gray-100 pt-3">
      <div className="text-xs font-medium text-gray-500 mb-1.5">History</div>
      <div className="space-y-1">
        {history.map((h, i) => (
          <div key={i} className="text-xs text-gray-500 flex gap-2">
            <span className="text-gray-400 shrink-0">{fmtDate(h.at)}</span>
            <span><span className="font-medium text-gray-700">{EVENT_LABEL[h.event] ?? h.event}</span>
              {h.byName ? ` by ${h.byName}` : ''}{h.note ? ` — ${h.note}` : ''}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Logger view — log + track your own business-account expenses
// ─────────────────────────────────────────────────────────────────────────────
function MyExpensesView() {
  const { user } = useAuth()
  const canLog = (user?.roles ?? []).some(r => LOGGER_ROLES.includes(r))
  const [expenses, setExpenses] = useState<Expense[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<Expense | 'new' | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try { setExpenses((await apiGet<{ expenses: Expense[] }>('/expenses/mine')).expenses); setErr(null) }
    catch (e) { setErr(apiErrorMessage(e)) } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <h1 className="text-xl font-bold">Expenses</h1>
        {canLog && (
          <button onClick={() => setEditing('new')}
            className="bg-gray-900 text-white rounded-lg px-3 py-2 text-sm font-medium flex items-center gap-1.5 shrink-0">
            <Plus className="w-4 h-4" /> Log expense
          </button>
        )}
      </div>
      <p className="text-sm text-gray-500 mb-5">Record an expense paid from the business account when receiving or shipping goods — no reimbursement needed.</p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}
      {!loading && !err && expenses.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <Wallet className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">No expenses logged yet.</div>
        </div>
      )}

      <div className="space-y-2">
        {expenses.map(c => (
          <div key={c._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm">{c.lines.map(l => l.categoryLabel).join(', ') || 'Expense'}</div>
                <div className="text-xs text-gray-400">{fmtDate(c.createdAt)} · {c.lines.length} item{c.lines.length === 1 ? '' : 's'}{c.payee ? ` · ${c.payee}` : ''}</div>
              </div>
              <div className="text-right shrink-0">
                <div className="font-bold text-sm tabular-nums">{rupees(c.total)}</div>
                <StatusPill status={c.status} />
              </div>
            </div>
            {c.status === 'needs_info' && c.sendBackReason && (
              <div className="text-xs text-amber-700 bg-amber-50 rounded p-2 mt-2">Changes requested: {c.sendBackReason}</div>
            )}
            {c.status === 'rejected' && c.rejectReason && (
              <div className="text-xs text-rose-700 bg-rose-50 rounded p-2 mt-2">Rejected: {c.rejectReason}</div>
            )}
            <div className="flex gap-2 mt-2 items-center">
              {(c.status === 'draft' || c.status === 'needs_info') && (
                <button onClick={() => setEditing(c)} className="text-xs font-medium text-gray-700 border border-gray-200 rounded-lg px-2.5 py-1.5">
                  {c.status === 'needs_info' ? 'Fix & resubmit' : 'Edit'}
                </button>
              )}
              <button onClick={() => setEditing(c)} className="text-xs text-gray-500 px-1.5 py-1.5">View</button>
              <AddReceipt expense={c} onDone={load} />
            </div>
          </div>
        ))}
      </div>

      {editing && (
        <ExpenseEditor expense={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load() }} />
      )}
    </div>
  )
}

interface FormLine {
  categoryKey: string; description: string; amount: string; expenseDate: string
  existingReceipts: string[]; newFiles: File[]; noReceipt: boolean; noReceiptReason: string
}
const emptyLine = (): FormLine => ({
  categoryKey: '', description: '', amount: '', expenseDate: todayIso(),
  existingReceipts: [], newFiles: [], noReceipt: false, noReceiptReason: '',
})

// Create / edit / resubmit an expense. A read-only record (verified/rejected/withdrawn) shows detail
// only. `expense === null` means a fresh log.
function ExpenseEditor({ expense, onClose, onSaved }: { expense: Expense | null; onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const editable = !expense || expense.status === 'draft' || expense.status === 'needs_info'
  const [categories, setCategories] = useState<Category[]>([])
  const canDue = (user?.roles ?? []).some(r => MONEY_ROLES.includes(r))
  const [payee, setPayee] = useState(expense?.payee ?? '')
  const [purpose, setPurpose] = useState(expense?.purpose ?? '')
  const [paidVia, setPaidVia] = useState(expense?.paidVia ?? '')
  const [paymentTiming, setPaymentTiming] = useState<'paid' | 'due'>(expense?.paymentTiming ?? 'paid')
  const [dueDate, setDueDate] = useState((expense?.dueDate ?? '').slice(0, 10))
  const [clientName, setClientName] = useState(expense?.clientName ?? '')
  const [clientGstin, setClientGstin] = useState(expense?.clientGstin ?? '')
  // Client dropdown: '' = none picked, 'manual' = free-form (escape hatch for a client not yet in
  // Client Setup), else a clientGstin value selected from the directory (auto-fills clientName too).
  const [clientRows, setClientRows] = useState<ClientRow[]>([])
  const [clientMode, setClientMode] = useState<string>(expense?.clientGstin ? 'manual' : '')
  const [lines, setLines] = useState<FormLine[]>(
    expense
      ? expense.lines.map(l => ({
          categoryKey: l.categoryKey, description: l.description, amount: String(l.amount),
          expenseDate: (l.expenseDate || '').slice(0, 10), existingReceipts: l.receipts.map(r => r.url),
          newFiles: [], noReceipt: l.noReceipt, noReceiptReason: l.noReceiptReason,
        }))
      : [emptyLine()],
  )
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    apiGet<{ categories: Category[] }>('/expenses/categories').then(r => setCategories(r.categories)).catch(() => {})
  }, [])
  useEffect(() => {
    apiGet<{ clients: ClientRow[] }>('/client-terms').then(r => {
      setClientRows(r.clients)
      // If the existing client matches the directory, prefer the dropdown over manual entry.
      if (expense?.clientGstin && r.clients.some(c => c.clientGstin === expense.clientGstin)) setClientMode(expense.clientGstin)
    }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const total = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0)
  const setLine = (i: number, patch: Partial<FormLine>) => setLines(ls => ls.map((l, j) => j === i ? { ...l, ...patch } : l))

  const buildPayloadLines = async () => {
    const out = []
    for (const l of lines) {
      const uploaded: string[] = []
      for (const f of l.newFiles) uploaded.push(await uploadPhoto(f, orgId, 'expenses'))
      const receipts = [...l.existingReceipts, ...uploaded].map(url => ({ url }))
      out.push({
        categoryKey: l.categoryKey, description: l.description.trim(),
        amount: Number(l.amount) || 0, expenseDate: l.expenseDate,
        receipts, noReceipt: l.noReceipt, noReceiptReason: l.noReceiptReason.trim(),
      })
    }
    return out
  }

  const validate = (): string | null => {
    if (lines.length === 0) return 'Add at least one expense.'
    for (const l of lines) {
      if (!l.categoryKey) return 'Pick a category for every line.'
      if (!(Number(l.amount) > 0)) return 'Enter an amount for every line.'
      if (!l.expenseDate) return 'Set a date for every line.'
    }
    return null
  }
  const receiptsMissing = lines.some(l => l.existingReceipts.length + l.newFiles.length === 0 && !(l.noReceipt && l.noReceiptReason.trim()))

  const meta = {
    payee: payee.trim(), purpose: purpose.trim(), paidVia,
    paymentTiming: canDue ? paymentTiming : 'paid',
    dueDate: canDue && paymentTiming === 'due' ? dueDate : '',
    clientName: clientName.trim(), clientGstin: clientGstin.trim(),
  }

  const persist = async (): Promise<string | null> => {
    const v = validate()
    if (v) { setErr(v); return null }
    const payloadLines = await buildPayloadLines()
    if (expense) { await apiPatch(`/expenses/${expense._id}`, { lines: payloadLines, ...meta }); return expense._id }
    const r = await apiPost<{ id: string }>('/expenses', { lines: payloadLines, ...meta })
    return r.id
  }

  const saveDraft = async () => {
    setSaving(true); setErr(null)
    try {
      const id = await persist()
      if (!id) { setSaving(false); return }
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }
  const submit = async () => {
    if (receiptsMissing) { setErr('Each line needs a receipt photo, or tick "no receipt" with a reason.'); return }
    setSaving(true); setErr(null)
    try {
      const id = await persist()
      if (!id) { setSaving(false); return }
      await apiPost(`/expenses/${id}/submit`)
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }
  const withdraw = async () => {
    if (!expense) return
    setSaving(true); setErr(null)
    try { await apiPost(`/expenses/${expense._id}/withdraw`); onSaved() }
    catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg sm:rounded-xl rounded-t-xl max-h-[92vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 mb-3">
          <button onClick={onClose} className="text-gray-400"><ChevronLeft className="w-5 h-5" /></button>
          <h2 className="text-lg font-bold">{!expense ? 'Log expense' : editable ? 'Edit expense' : 'Expense'}</h2>
          {expense && <span className="ml-auto"><StatusPill status={expense.status} /></span>}
        </div>

        {expense && expense.status === 'needs_info' && expense.sendBackReason && (
          <div className="text-sm text-amber-700 bg-amber-50 rounded-lg p-2.5 mb-3">Changes requested: {expense.sendBackReason}</div>
        )}

        {!editable && expense ? (
          <>
            <MetaLine exp={expense} />
            <LineList lines={expense.lines} />
            <div className="flex justify-between text-sm font-bold mt-3"><span>Total</span><span className="tabular-nums">{rupees(expense.total)}</span></div>
            <History history={expense.history} />
          </>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-sm col-span-2">
                <span className="text-gray-600">Paid to (payee)</span>
                <input value={payee} onChange={e => setPayee(e.target.value)} placeholder="e.g. Ganesh Transport"
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              </label>
              <label className="block text-sm col-span-2">
                <span className="text-gray-600">What was it for?</span>
                <input value={purpose} onChange={e => setPurpose(e.target.value)} placeholder="e.g. inbound wheat unloading labour"
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              </label>
              <label className="block text-sm col-span-2">
                <span className="text-gray-600">How was it paid?</span>
                <select value={paidVia} onChange={e => setPaidVia(e.target.value)}
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
                  {PAID_VIA.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
              </label>
              {canDue && (
                <div className="col-span-2">
                  <span className="text-gray-600 text-sm">When?</span>
                  <div className="mt-1 flex gap-2">
                    <button type="button" onClick={() => setPaymentTiming('paid')}
                      className={`flex-1 rounded-lg px-3 py-2 text-sm border ${paymentTiming === 'paid' ? 'bg-emerald-50 border-emerald-300 text-emerald-800 font-medium' : 'border-gray-200 text-gray-600'}`}>
                      Already paid
                    </button>
                    <button type="button" onClick={() => setPaymentTiming('due')}
                      className={`flex-1 rounded-lg px-3 py-2 text-sm border ${paymentTiming === 'due' ? 'bg-amber-50 border-amber-300 text-amber-800 font-medium' : 'border-gray-200 text-gray-600'}`}>
                      Owed — bill to pay
                    </button>
                  </div>
                </div>
              )}
              {canDue && paymentTiming === 'due' && (
                <label className="block text-sm col-span-2">
                  <span className="text-gray-600">Due date</span>
                  <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)}
                    className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                </label>
              )}
              <label className="block text-sm col-span-2">
                <span className="text-gray-600">Client (optional)</span>
                <select value={clientMode} onChange={e => {
                  const v = e.target.value
                  setClientMode(v)
                  if (v === '') { setClientName(''); setClientGstin('') }
                  else if (v !== 'manual') {
                    const c = clientRows.find(c => c.clientGstin === v)
                    if (c) { setClientName(c.clientName); setClientGstin(c.clientGstin) }
                  }
                }} className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
                  <option value="">— none —</option>
                  {clientRows.map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.shortName || c.clientName}</option>)}
                  <option value="manual">+ Enter manually</option>
                </select>
              </label>
              {clientMode === 'manual' && (
                <>
                  <label className="block text-sm">
                    <span className="text-gray-600">Client name</span>
                    <input value={clientName} onChange={e => setClientName(e.target.value)} placeholder="if this cost is for one client"
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  </label>
                  <label className="block text-sm">
                    <span className="text-gray-600">Client GSTIN</span>
                    <input value={clientGstin} onChange={e => setClientGstin(e.target.value)}
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  </label>
                </>
              )}
            </div>

            {lines.map((l, i) => (
              <div key={i} className="border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-gray-500">Item {i + 1}</span>
                  {lines.length > 1 && (
                    <button onClick={() => setLines(ls => ls.filter((_, j) => j !== i))} className="text-gray-400"><Trash2 className="w-4 h-4" /></button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block text-sm col-span-2">
                    <span className="text-gray-600">Category</span>
                    <select value={l.categoryKey} onChange={e => setLine(i, { categoryKey: e.target.value })}
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
                      <option value="">— pick —</option>
                      {categories.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                    </select>
                  </label>
                  <label className="block text-sm">
                    <span className="text-gray-600">Amount (₹)</span>
                    <input type="number" min={0} value={l.amount} onChange={e => setLine(i, { amount: e.target.value })}
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm tabular-nums" />
                  </label>
                  <label className="block text-sm">
                    <span className="text-gray-600">Date</span>
                    <input type="date" value={l.expenseDate} onChange={e => setLine(i, { expenseDate: e.target.value })}
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  </label>
                  <label className="block text-sm col-span-2">
                    <span className="text-gray-600">Description</span>
                    <input value={l.description} onChange={e => setLine(i, { description: e.target.value })} placeholder="e.g. hamali charges"
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  </label>
                </div>
                <div className="mt-2">
                  {l.existingReceipts.length > 0 && (
                    <div className="flex gap-1.5 mb-2 flex-wrap">
                      {l.existingReceipts.map((url, j) => (
                        <div key={j} className="relative">
                          <img src={url} alt="receipt" className="h-12 w-12 rounded object-cover border border-gray-200" />
                          <button onClick={() => setLine(i, { existingReceipts: l.existingReceipts.filter((_, k) => k !== j) })}
                            className="absolute -top-1.5 -right-1.5 bg-white rounded-full border border-gray-300 p-0.5"><Trash2 className="w-3 h-3 text-gray-500" /></button>
                        </div>
                      ))}
                    </div>
                  )}
                  {!l.noReceipt && (
                    <>
                      <span className="text-xs text-gray-500">Receipt photo(s)</span>
                      <LocalPhotoPicker files={l.newFiles} onChange={files => setLine(i, { newFiles: files })} disabled={saving} />
                    </>
                  )}
                  <label className="flex items-center gap-2 text-xs text-gray-600 mt-2">
                    <input type="checkbox" checked={l.noReceipt} onChange={e => setLine(i, { noReceipt: e.target.checked })} />
                    No receipt available
                  </label>
                  {l.noReceipt && (
                    <input value={l.noReceiptReason} onChange={e => setLine(i, { noReceiptReason: e.target.value })} placeholder="Why is there no receipt?"
                      className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  )}
                </div>
              </div>
            ))}
            <button onClick={() => setLines(ls => [...ls, emptyLine()])}
              className="w-full border border-dashed border-gray-300 rounded-lg py-2 text-sm text-gray-500 flex items-center justify-center gap-1.5">
              <Plus className="w-4 h-4" /> Add another item
            </button>

            <div className="flex justify-between text-sm font-bold pt-1"><span>Total</span><span className="tabular-nums">{rupees(total)}</span></div>
            {err && <p className="text-sm text-red-600">{err}</p>}
            <div className="flex gap-2 pt-1">
              {expense && <button onClick={withdraw} disabled={saving} className="text-sm text-rose-600 px-2">Withdraw</button>}
              <button onClick={saveDraft} disabled={saving} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm disabled:opacity-50">Save draft</button>
              <button onClick={submit} disabled={saving} className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
                {saving ? 'Working…' : expense?.status === 'needs_info' ? 'Resubmit' : 'Log expense'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Plant-manager view — verification queue + history
// ─────────────────────────────────────────────────────────────────────────────
// Recurring "expected this month" drafts — pre-filled, editable amount + Record (money roles).
function ExpectedThisMonth({ onRecorded }: { onRecorded: () => void }) {
  const [drafts, setDrafts] = useState<Expense[]>([])
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await apiGet<{ expenses: Expense[] }>('/expenses/expected')
      setDrafts(r.expenses)
      setAmounts(Object.fromEntries(r.expenses.map(d => [d._id, String(d.total)])))
    } catch { /* money-role-only; ignore for others */ }
  }, [])
  useEffect(() => { load() }, [load])

  if (drafts.length === 0) return null

  const record = async (d: Expense) => {
    setBusy(d._id)
    try {
      await apiPost(`/expenses/${d._id}/record`, { amount: Number(amounts[d._id]) })
      await load(); onRecorded()
    } catch (e) { alert(apiErrorMessage(e)) } finally { setBusy(null) }
  }

  return (
    <>
      <SectionLabel>Expected this month</SectionLabel>
      <div className="space-y-2 mb-2">
        {drafts.map(d => {
          const line = d.lines[0]
          const overdue = line?.expenseDate ? new Date(line.expenseDate) < new Date() : false
          return (
            <div key={d._id} className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium truncate">{d.purpose || line?.categoryLabel || 'Recurring'}</div>
                <div className="text-xs text-gray-400">
                  {line?.categoryLabel} · {fmtDate(line?.expenseDate)}{d.paymentTiming === 'due' ? ' · bill' : ''}
                  {overdue ? ' · unconfirmed' : ''}
                </div>
              </div>
              <input type="number" min={0} value={amounts[d._id] ?? ''} onChange={e => setAmounts(a => ({ ...a, [d._id]: e.target.value }))}
                className="w-28 border border-gray-200 rounded-lg px-2 py-1.5 text-sm tabular-nums text-right" />
              <button onClick={() => record(d)} disabled={busy === d._id}
                className="bg-indigo-600 text-white rounded-lg px-3 py-1.5 text-sm font-semibold disabled:opacity-50 whitespace-nowrap">Record</button>
            </div>
          )
        })}
      </div>
    </>
  )
}

// Money-out this month by category (recorded expenses), with month nav. The cash-basis-ish "what did
// we spend" panel; seed for the monthly statement (SP2).
function MonthlyTotals() {
  const [month, setMonth] = useState<string>(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7))
  const [data, setData] = useState<{ total: number; byCategory: { categoryKey: string; categoryLabel: string; total: number }[] } | null>(null)
  useEffect(() => {
    apiGet<{ total: number; byCategory: { categoryKey: string; categoryLabel: string; total: number }[] }>(`/expenses/monthly-totals?month=${month}`)
      .then(setData).catch(() => setData(null))
  }, [month])
  const shift = (delta: number) => {
    const [y, m] = month.split('-').map(Number)
    const d = new Date(Date.UTC(y, m - 1 + delta, 1))
    setMonth(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }
  const monthLabel = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', month: 'long', year: 'numeric' })
  if (!data) return null
  return (
    <>
      <div className="flex items-center justify-between mt-1">
        <SectionLabel>Spent · {monthLabel}</SectionLabel>
        <div className="flex gap-1 -mt-1">
          <button onClick={() => shift(-1)} className="text-gray-400 hover:text-gray-700 px-2 text-lg leading-none">‹</button>
          <button onClick={() => shift(1)} className="text-gray-400 hover:text-gray-700 px-2 text-lg leading-none">›</button>
        </div>
      </div>
      <div className="bg-white border border-gray-200 rounded-lg p-3 mb-2">
        <div className="flex justify-between text-sm font-bold mb-2"><span>Total</span><span className="tabular-nums">{rupees(data.total)}</span></div>
        {data.byCategory.length === 0
          ? <p className="text-sm text-gray-400">No recorded expenses this month.</p>
          : <div className="space-y-1">
              {data.byCategory.map(c => (
                <div key={c.categoryKey} className="flex justify-between text-sm text-gray-600">
                  <span className="truncate">{c.categoryLabel}</span>
                  <span className="tabular-nums">{rupees(c.total)}</span>
                </div>
              ))}
            </div>}
      </div>
    </>
  )
}

function VerifyQueueView({ canManage, canAdd }: { canManage: boolean; canAdd: boolean }) {
  const [expenses, setExpenses] = useState<Expense[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [selected, setSelected] = useState<Expense | null>(null)
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try { setExpenses((await apiGet<{ expenses: Expense[] }>('/expenses')).expenses); setErr(null) }
    catch (e) { setErr(apiErrorMessage(e)) } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const pendingAmt = expenses.filter(c => c.status === 'logged').reduce((s, c) => s + c.total, 0)
  const active = expenses.filter(c => ['logged', 'needs_info'].includes(c.status))
  const history = expenses.filter(c => ['verified', 'rejected', 'withdrawn'].includes(c.status))

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <div className="flex items-baseline justify-between">
        <h1 className="text-xl font-bold mb-1">Expenses</h1>
        {canAdd && <button onClick={() => setAdding(true)} className="text-sm font-medium text-blue-600 hover:text-blue-800">+ Add an expense</button>}
      </div>
      <p className="text-sm text-gray-500 mb-5">
        {canManage
          ? 'Verify expenses paid from the business account. Logged expenses post a settled cash-out to payables — verify that each was recorded correctly.'
          : canAdd
            ? 'Expenses paid from the business account. You can log your own; verification is done by plant manager/accountant.'
            : 'Expenses paid from the business account. Read-only.'}
      </p>

      {!loading && !err && (
        <div className="grid grid-cols-1 gap-3 mb-5">
          <div className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="text-xs text-gray-400">Awaiting verification</div>
            <div className="text-lg font-bold tabular-nums text-blue-700">{rupees(pendingAmt)}</div>
          </div>
        </div>
      )}

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}

      {canManage && <ExpectedThisMonth onRecorded={load} />}
      <MonthlyTotals />

      {!loading && !err && (
        <>
          <SectionLabel>To verify</SectionLabel>
          {active.length === 0 && <div className="text-sm text-gray-400 py-4">Nothing waiting.</div>}
          <div className="space-y-2">{active.map(c => <ExpenseRow key={c._id} exp={c} onClick={() => setSelected(c)} />)}</div>

          {history.length > 0 && (
            <>
              <SectionLabel>History</SectionLabel>
              <div className="space-y-2">{history.map(c => <ExpenseRow key={c._id} exp={c} onClick={() => setSelected(c)} />)}</div>
            </>
          )}
        </>
      )}

      {selected && <VerifyDrawer exp={selected} canManage={canManage} onClose={() => setSelected(null)} onChanged={() => { setSelected(null); load() }} />}
      {adding && <ExpenseEditor expense={null} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load() }} />}
    </div>
  )
}

const SectionLabel = ({ children }: { children: React.ReactNode }) =>
  <div className="text-xs font-semibold text-gray-400 uppercase tracking-wide mt-5 mb-2">{children}</div>

function ExpenseRow({ exp, onClick }: { exp: Expense; onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-full text-left bg-white border border-gray-200 rounded-lg p-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-sm">{exp.loggedByName || 'Staff'}{exp.payee ? ` → ${exp.payee}` : ''}</div>
          <div className="text-xs text-gray-400">{fmtDate(exp.createdAt)} · {exp.lines.map(l => l.categoryLabel).join(', ')}</div>
        </div>
        <div className="text-right shrink-0">
          <div className="font-bold text-sm tabular-nums">{rupees(exp.total)}</div>
          <StatusPill status={exp.status} />
        </div>
      </div>
    </button>
  )
}

function VerifyDrawer({ exp, canManage, onClose, onChanged }: { exp: Expense; canManage: boolean; onClose: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'send_back' | 'reject'>('view')
  const [reason, setReason] = useState('')

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null)
    try { await fn(); onChanged() } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }
  const verify = () => act(() => apiPost(`/expenses/${exp._id}/verify`))
  const sendBack = () => { if (!reason.trim()) { setErr('Give a reason.'); return } act(() => apiPost(`/expenses/${exp._id}/send-back`, { reason: reason.trim() })) }
  const reject = () => { if (!reason.trim()) { setErr('Give a reason.'); return } act(() => apiPost(`/expenses/${exp._id}/reject`, { reason: reason.trim() })) }
  const markPaid = () => act(() => apiPost(`/expenses/${exp._id}/mark-paid`))

  // Read-only viewers (analyst) never see action affordances — gated on canManage, not just status.
  const canVerify = canManage && exp.status === 'logged'
  const canReject = canManage && ['logged', 'needs_info', 'verified'].includes(exp.status)
  // An owed-later bill that's been recorded but not yet paid → offer Mark paid (settles the payable).
  const canMarkPaid = canManage && exp.paymentTiming === 'due' && !exp.paidDate && ['logged', 'verified'].includes(exp.status)

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg sm:rounded-xl rounded-t-xl max-h-[92vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 mb-1">
          <button onClick={onClose} className="text-gray-400"><ChevronLeft className="w-5 h-5" /></button>
          <h2 className="text-lg font-bold">{exp.loggedByName || 'Expense'}</h2>
          <span className="ml-auto"><StatusPill status={exp.status} /></span>
        </div>
        <div className="text-sm text-gray-500 mb-1">{fmtDate(exp.createdAt)} · <span className="font-bold text-gray-800">{rupees(exp.total)}</span></div>
        <MetaLine exp={exp} />
        <div className="mt-3" />

        <LineList lines={exp.lines} />
        {canManage && <AddReceipt expense={exp} onDone={onChanged} />}
        <History history={exp.history} />

        {err && <p className="text-sm text-red-600 mt-3">{err}</p>}

        {mode === 'send_back' || mode === 'reject' ? (
          <div className="mt-3 space-y-2">
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} autoFocus
              placeholder={mode === 'send_back' ? 'What needs fixing?' : 'Why is this rejected?'}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            <div className="flex gap-2">
              <button onClick={() => { setMode('view'); setReason('') }} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
              <button onClick={mode === 'send_back' ? sendBack : reject} disabled={busy}
                className={`flex-1 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50 ${mode === 'send_back' ? 'bg-amber-600' : 'bg-rose-600'}`}>
                {mode === 'send_back' ? 'Send back' : 'Reject'}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2 mt-4">
            {canVerify && <button onClick={verify} disabled={busy} className="flex-1 min-w-[120px] bg-emerald-600 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">Verify</button>}
            {canMarkPaid && <button onClick={markPaid} disabled={busy} className="flex-1 min-w-[120px] bg-indigo-600 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">Mark paid</button>}
            {canVerify && <button onClick={() => setMode('send_back')} className="flex-1 min-w-[100px] border border-amber-300 text-amber-700 rounded-lg py-2.5 text-sm font-medium">Send back</button>}
            {canReject && <button onClick={() => setMode('reject')} className="flex-1 min-w-[100px] border border-rose-300 text-rose-700 rounded-lg py-2.5 text-sm font-medium">Reject</button>}
          </div>
        )}
      </div>
    </div>
  )
}

// Attach a receipt to an expense AFTER it is past editing (logged / verified) — the late-invoice
// case. Draft/needs_info already have full receipt editing in the editor, so this only shows once the
// expense is closed to edits. Appends to the first line; never changes the amount. Visible to the
// owner and to money roles (the server enforces the same rule).
function AddReceipt({ expense, onDone }: { expense: Expense; onDone: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  if (!['logged', 'verified'].includes(expense.status)) return null

  const save = async () => {
    if (!files.length) return
    setSaving(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadPhoto(f, orgId, 'expenses'))
      await apiPost(`/expenses/${expense._id}/receipt`, { photos })
      setFiles([]); setOpen(false); onDone()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  if (!open) return (
    <button onClick={() => setOpen(true)}
      className="text-xs font-medium text-indigo-600 border border-indigo-200 rounded-lg px-2.5 py-1.5">
      Add receipt
    </button>
  )
  return (
    <div className="mt-2 w-full">
      <LocalPhotoPicker files={files} onChange={setFiles} disabled={saving} />
      {err && <div className="text-xs text-red-600 mt-1">{err}</div>}
      <div className="flex gap-2 mt-2">
        <button onClick={() => { setOpen(false); setFiles([]) }} className="text-xs border border-gray-200 rounded-lg px-2.5 py-1.5">Cancel</button>
        <button onClick={save} disabled={saving || !files.length}
          className="text-xs bg-indigo-600 text-white rounded-lg px-2.5 py-1.5 disabled:opacity-50">
          {saving ? 'Uploading…' : 'Save receipt'}
        </button>
      </div>
    </div>
  )
}
