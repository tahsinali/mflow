import { useEffect, useState, useCallback } from 'react'
import { Receipt, Plus, Trash2, ChevronLeft } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import { uploadPhoto } from '../photos/uploadPhoto'

// One role-adaptive page behind a single "Reimbursements" nav link: a plant_manager gets the approval
// queue + history; everyone else gets their own request form + history. Money shown here is either the
// caller's own (requestor view) or the plant_manager's remit — no ₹-visibility breach.

type Status = 'draft' | 'submitted' | 'needs_info' | 'approved' | 'rejected' | 'paid' | 'withdrawn'
interface Receipt { url: string }
interface Line {
  categoryKey: string; categoryLabel: string; description: string; amount: number
  expenseDate: string; receipts: Receipt[]; noReceipt: boolean; noReceiptReason: string
}
interface HistoryEvent { event: string; byName: string; at: string; note: string }
interface Claim {
  _id: string; status: Status; submittedByName: string; total: number; lines: Line[]
  history: HistoryEvent[]; sendBackReason: string; rejectReason: string
  decidedByName?: string; decidedAt?: string; payoutMethod?: string; paidAt?: string
  createdAt: string; updatedAt: string
}
interface Category { key: string; label: string }

const rupees = (n: number) => `₹${Math.round((n || 0)).toLocaleString('en-IN')}`
const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—'
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

const STATUS_PILL: Record<Status, string> = {
  draft: 'bg-gray-100 text-gray-600',
  submitted: 'bg-blue-100 text-blue-700',
  needs_info: 'bg-amber-100 text-amber-700',
  approved: 'bg-indigo-100 text-indigo-700',
  paid: 'bg-emerald-100 text-emerald-700',
  rejected: 'bg-rose-100 text-rose-700',
  withdrawn: 'bg-gray-100 text-gray-400',
}
const STATUS_LABEL: Record<Status, string> = {
  draft: 'Draft', submitted: 'Awaiting approval', needs_info: 'Needs changes',
  approved: 'Approved · unpaid', paid: 'Paid', rejected: 'Rejected', withdrawn: 'Withdrawn',
}
const EVENT_LABEL: Record<string, string> = {
  submitted: 'Submitted', sent_back: 'Sent back', resubmitted: 'Resubmitted',
  approved: 'Approved', rejected: 'Rejected', paid: 'Paid', withdrawn: 'Withdrawn',
}

// Oversight staff only — managers, supervisors, and accounting. Mirrors the nav-link visibility and
// the backend `canClaim` gate; a floor worker reaching this via a direct link gets a clear message
// rather than a broken form. plant_manager gets the approval queue; everyone else their own requests.
const CLAIM_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor', 'accountant']

export default function ReimbursementsPage() {
  const { user } = useAuth()
  const roles = user?.roles ?? []
  const isAnalyst = roles.includes('analyst')
  const isHr = roles.includes('hr')
  if (!roles.some(r => CLAIM_ROLES.includes(r)) && !isAnalyst && !isHr) {
    return (
      <div className="max-w-lg mx-auto px-4 py-16 text-center text-gray-400">
        <Receipt className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <div className="text-sm">Reimbursements aren’t available for your role.</div>
      </div>
    )
  }
  // plant_manager approves; accountant AND analyst see the full register read-only (books/
  // reconciliation for accountant; analyst's income/expense split shows expenses, and a
  // reimbursement is money OUT); hr reads the register and pays approved claims but cannot
  // approve/reject/send-back; everyone else files + tracks only their own.
  const isPm = roles.includes('plant_manager')
  const canSeeAll = isPm || roles.includes('accountant') || isAnalyst || isHr
  return canSeeAll ? <ApprovalQueueView canApprove={isPm} canPay={isPm || isHr} /> : <MyRequestsView />
}

function StatusPill({ status }: { status: Status }) {
  return <span className={`text-[11px] px-1.5 py-0.5 rounded-full whitespace-nowrap ${STATUS_PILL[status]}`}>{STATUS_LABEL[status]}</span>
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
// Requestor view — file + track your own claims
// ─────────────────────────────────────────────────────────────────────────────
function MyRequestsView() {
  const [claims, setClaims] = useState<Claim[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<Claim | 'new' | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try { setClaims((await apiGet<{ claims: Claim[] }>('/reimbursements/mine')).claims); setErr(null) }
    catch (e) { setErr(apiErrorMessage(e)) } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <h1 className="text-xl font-bold">Reimbursements</h1>
        <button onClick={() => setEditing('new')}
          className="bg-gray-900 text-white rounded-lg px-3 py-2 text-sm font-medium flex items-center gap-1.5 shrink-0">
          <Plus className="w-4 h-4" /> New claim
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-5">File an out-of-pocket expense and track its approval.</p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}
      {!loading && !err && claims.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <Receipt className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">No claims yet.</div>
        </div>
      )}

      <div className="space-y-2">
        {claims.map(c => (
          <div key={c._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm">{c.lines.map(l => l.categoryLabel).join(', ') || 'Claim'}</div>
                <div className="text-xs text-gray-400">{fmtDate(c.createdAt)} · {c.lines.length} item{c.lines.length === 1 ? '' : 's'}</div>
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
            <div className="flex gap-2 mt-2">
              {(c.status === 'draft' || c.status === 'needs_info') && (
                <button onClick={() => setEditing(c)} className="text-xs font-medium text-gray-700 border border-gray-200 rounded-lg px-2.5 py-1.5">
                  {c.status === 'needs_info' ? 'Fix & resubmit' : 'Edit'}
                </button>
              )}
              <button onClick={() => setEditing(c)} className="text-xs text-gray-500 px-1.5 py-1.5">View</button>
            </div>
          </div>
        ))}
      </div>

      {editing && (
        <ClaimEditor claim={editing === 'new' ? null : editing}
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

// Create / edit / resubmit a claim. A read-only claim (approved/paid/rejected/withdrawn) shows detail
// only. `claim === null` means a fresh claim.
function ClaimEditor({ claim, onClose, onSaved }: { claim: Claim | null; onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const editable = !claim || claim.status === 'draft' || claim.status === 'needs_info'
  const [categories, setCategories] = useState<Category[]>([])
  const [lines, setLines] = useState<FormLine[]>(
    claim
      ? claim.lines.map(l => ({
          categoryKey: l.categoryKey, description: l.description, amount: String(l.amount),
          expenseDate: (l.expenseDate || '').slice(0, 10), existingReceipts: l.receipts.map(r => r.url),
          newFiles: [], noReceipt: l.noReceipt, noReceiptReason: l.noReceiptReason,
        }))
      : [emptyLine()],
  )
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    apiGet<{ categories: Category[] }>('/reimbursements/categories').then(r => setCategories(r.categories)).catch(() => {})
  }, [])

  const total = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0)
  const setLine = (i: number, patch: Partial<FormLine>) => setLines(ls => ls.map((l, j) => j === i ? { ...l, ...patch } : l))

  // Upload new files, merge with kept existing receipts, and shape the line payload the API expects.
  const buildPayloadLines = async () => {
    const out = []
    for (const l of lines) {
      const uploaded: string[] = []
      for (const f of l.newFiles) uploaded.push(await uploadPhoto(f, orgId, 'reimbursements'))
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

  const persist = async (): Promise<string | null> => {
    const v = validate()
    if (v) { setErr(v); return null }
    const payloadLines = await buildPayloadLines()
    if (claim) { await apiPatch(`/reimbursements/${claim._id}`, { lines: payloadLines }); return claim._id }
    const r = await apiPost<{ id: string }>('/reimbursements', { lines: payloadLines })
    return r.id
  }

  const saveDraft = async () => {
    setSaving(true); setErr(null)
    try {
      const id = await persist()
      if (!id) { setSaving(false); return } // validation failed — keep the modal open with the error
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }
  const submit = async () => {
    if (receiptsMissing) { setErr('Each line needs a receipt, or tick "no receipt" with a reason.'); return }
    setSaving(true); setErr(null)
    try {
      const id = await persist()
      if (!id) { setSaving(false); return }
      await apiPost(`/reimbursements/${id}/submit`)
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }
  const withdraw = async () => {
    if (!claim) return
    setSaving(true); setErr(null)
    try { await apiPost(`/reimbursements/${claim._id}/withdraw`); onSaved() }
    catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg sm:rounded-xl rounded-t-xl max-h-[92vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 mb-3">
          <button onClick={onClose} className="text-gray-400"><ChevronLeft className="w-5 h-5" /></button>
          <h2 className="text-lg font-bold">{!claim ? 'New claim' : editable ? 'Edit claim' : 'Claim'}</h2>
          {claim && <span className="ml-auto"><StatusPill status={claim.status} /></span>}
        </div>

        {claim && claim.status === 'needs_info' && claim.sendBackReason && (
          <div className="text-sm text-amber-700 bg-amber-50 rounded-lg p-2.5 mb-3">Changes requested: {claim.sendBackReason}</div>
        )}

        {!editable && claim ? (
          <>
            <LineList lines={claim.lines} />
            <div className="flex justify-between text-sm font-bold mt-3"><span>Total</span><span className="tabular-nums">{rupees(claim.total)}</span></div>
            <History history={claim.history} />
          </>
        ) : (
          <div className="space-y-3">
            {lines.map((l, i) => (
              <div key={i} className="border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-gray-500">Expense {i + 1}</span>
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
                    <input value={l.description} onChange={e => setLine(i, { description: e.target.value })} placeholder="e.g. auto to supplier"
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
              <Plus className="w-4 h-4" /> Add another expense
            </button>

            <div className="flex justify-between text-sm font-bold pt-1"><span>Total</span><span className="tabular-nums">{rupees(total)}</span></div>
            {err && <p className="text-sm text-red-600">{err}</p>}
            <div className="flex gap-2 pt-1">
              {claim && <button onClick={withdraw} disabled={saving} className="text-sm text-rose-600 px-2">Withdraw</button>}
              <button onClick={saveDraft} disabled={saving} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm disabled:opacity-50">Save draft</button>
              <button onClick={submit} disabled={saving} className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
                {saving ? 'Working…' : claim?.status === 'needs_info' ? 'Resubmit' : 'Submit'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Plant-manager view — approval queue + history
// ─────────────────────────────────────────────────────────────────────────────
function ApprovalQueueView({ canApprove, canPay }: { canApprove: boolean; canPay: boolean }) {
  const [claims, setClaims] = useState<Claim[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [selected, setSelected] = useState<Claim | null>(null)
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try { setClaims((await apiGet<{ claims: Claim[] }>('/reimbursements')).claims); setErr(null) }
    catch (e) { setErr(apiErrorMessage(e)) } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const pendingAmt = claims.filter(c => c.status === 'submitted').reduce((s, c) => s + c.total, 0)
  const approvedUnpaid = claims.filter(c => c.status === 'approved').reduce((s, c) => s + c.total, 0)
  const active = claims.filter(c => ['submitted', 'needs_info', 'approved'].includes(c.status))
  const history = claims.filter(c => ['paid', 'rejected', 'withdrawn'].includes(c.status))

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <div className="flex items-baseline justify-between">
        <h1 className="text-xl font-bold mb-1">Reimbursements</h1>
        <button onClick={() => setAdding(true)} className="text-sm font-medium text-blue-600 hover:text-blue-800">+ Add a reimbursement</button>
      </div>
      <p className="text-sm text-gray-500 mb-5">{canApprove
        ? 'Approve staff out-of-pocket claims. Approved claims post to payables and appear in Cash Flow.'
        : canPay
        ? 'Mark approved claims as paid. Approve/reject stays with the plant manager.'
        : 'View staff reimbursement claims and their status. Approved claims post to payables and appear in Cash Flow.'}</p>

      {!loading && !err && (
        <div className="grid grid-cols-2 gap-3 mb-5">
          <div className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="text-xs text-gray-400">Awaiting approval</div>
            <div className="text-lg font-bold tabular-nums text-blue-700">{rupees(pendingAmt)}</div>
          </div>
          <div className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="text-xs text-gray-400">Approved · unpaid</div>
            <div className="text-lg font-bold tabular-nums text-indigo-700">{rupees(approvedUnpaid)}</div>
          </div>
        </div>
      )}

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}

      {!loading && !err && (
        <>
          <SectionLabel>To review</SectionLabel>
          {active.length === 0 && <div className="text-sm text-gray-400 py-4">Nothing waiting.</div>}
          <div className="space-y-2">{active.map(c => <ClaimRow key={c._id} claim={c} onClick={() => setSelected(c)} />)}</div>

          {history.length > 0 && (
            <>
              <SectionLabel>History</SectionLabel>
              <div className="space-y-2">{history.map(c => <ClaimRow key={c._id} claim={c} onClick={() => setSelected(c)} />)}</div>
            </>
          )}
        </>
      )}

      {selected && <ApprovalDrawer claim={selected} canApprove={canApprove} canPay={canPay} onClose={() => setSelected(null)} onChanged={() => { setSelected(null); load() }} />}
      {adding && <ClaimEditor claim={null} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load() }} />}
    </div>
  )
}

const SectionLabel = ({ children }: { children: React.ReactNode }) =>
  <div className="text-xs font-semibold text-gray-400 uppercase tracking-wide mt-5 mb-2">{children}</div>

function ClaimRow({ claim, onClick }: { claim: Claim; onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-full text-left bg-white border border-gray-200 rounded-lg p-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-sm">{claim.submittedByName || 'Staff'}</div>
          <div className="text-xs text-gray-400">{fmtDate(claim.createdAt)} · {claim.lines.map(l => l.categoryLabel).join(', ')}</div>
        </div>
        <div className="text-right shrink-0">
          <div className="font-bold text-sm tabular-nums">{rupees(claim.total)}</div>
          <StatusPill status={claim.status} />
        </div>
      </div>
    </button>
  )
}

function ApprovalDrawer({ claim, canApprove, canPay: canPayRole, onClose, onChanged }: { claim: Claim; canApprove: boolean; canPay: boolean; onClose: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'send_back' | 'reject' | 'pay'>('view')
  const [reason, setReason] = useState('')
  const [method, setMethod] = useState('bank')

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null)
    try { await fn(); onChanged() } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }
  const approve = () => act(() => apiPost(`/reimbursements/${claim._id}/approve`))
  const sendBack = () => { if (!reason.trim()) { setErr('Give a reason.'); return } act(() => apiPost(`/reimbursements/${claim._id}/send-back`, { reason: reason.trim() })) }
  const reject = () => { if (!reason.trim()) { setErr('Give a reason.'); return } act(() => apiPost(`/reimbursements/${claim._id}/reject`, { reason: reason.trim() })) }
  const markPaid = () => act(() => apiPost(`/reimbursements/${claim._id}/mark-paid`, { payoutMethod: method }))

  // Accountant/analyst view is read-only. plant_manager gets approve/send-back/reject; plant_manager
  // and hr both get mark-paid (hr has payout execution only, no approval power).
  const canAct = canApprove && claim.status === 'submitted'
  const canPay = canPayRole && claim.status === 'approved'

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg sm:rounded-xl rounded-t-xl max-h-[92vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 mb-1">
          <button onClick={onClose} className="text-gray-400"><ChevronLeft className="w-5 h-5" /></button>
          <h2 className="text-lg font-bold">{claim.submittedByName || 'Claim'}</h2>
          <span className="ml-auto"><StatusPill status={claim.status} /></span>
        </div>
        <div className="text-sm text-gray-500 mb-3">{fmtDate(claim.createdAt)} · <span className="font-bold text-gray-800">{rupees(claim.total)}</span></div>

        <LineList lines={claim.lines} />
        <History history={claim.history} />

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
        ) : mode === 'pay' ? (
          <div className="mt-3 space-y-2">
            <label className="block text-sm"><span className="text-gray-600">Payout method</span>
              <select value={method} onChange={e => setMethod(e.target.value)} className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
                <option value="bank">Bank transfer</option><option value="cash">Cash</option><option value="payroll">Added to payroll</option>
              </select>
            </label>
            <div className="flex gap-2">
              <button onClick={() => setMode('view')} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
              <button onClick={markPaid} disabled={busy} className="flex-1 bg-emerald-600 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">Confirm paid</button>
            </div>
          </div>
        ) : canAct || canPay ? (
          <div className="flex flex-wrap gap-2 mt-4">
            {canAct && <button onClick={approve} disabled={busy} className="flex-1 min-w-[120px] bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">Approve</button>}
            {canAct && <button onClick={() => setMode('send_back')} className="flex-1 min-w-[100px] border border-amber-300 text-amber-700 rounded-lg py-2.5 text-sm font-medium">Send back</button>}
            {canAct && <button onClick={() => setMode('reject')} className="flex-1 min-w-[100px] border border-rose-300 text-rose-700 rounded-lg py-2.5 text-sm font-medium">Reject</button>}
            {canPay && <button onClick={() => setMode('pay')} className="flex-1 bg-emerald-600 text-white rounded-lg py-2.5 text-sm font-semibold">Mark paid</button>}
          </div>
        ) : (
          <div className="mt-4 text-xs text-gray-400">Read-only — reimbursement approvals are handled by the plant manager.</div>
        )}
      </div>
    </div>
  )
}
