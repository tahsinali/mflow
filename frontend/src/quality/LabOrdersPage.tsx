import { useEffect, useState, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { FlaskConical, Plus, X, Loader2, ChevronDown, ChevronUp } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage, apiErrorCode } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadPhoto } from '../photos/uploadPhoto'
import { MAX_PHOTOS } from '../photos/inspectionTags'

interface LabFile { url: string; name: string }
interface Item {
  _id: string; products: string[]; description: string; cost: number
  status: 'pending' | 'approved' | 'rework' | 'rejected'; reviewReason?: string; decidedByName?: string
}
interface TimelineEvent { event: string; byName?: string; at?: string; note?: string }
interface Order {
  _id: string; status: 'open' | 'approved' | 'rejected' | 'cancelled'
  requestedBy: string; requestedByName?: string; requestedAt: string; notes?: string
  quotationFiles?: LabFile[]; items: Item[]; approvedTotal?: number; expenseId?: string; timeline?: TimelineEvent[]
}

const rupees = (n?: number) => `₹${Math.round(n || 0).toLocaleString('en-IN')}`
const fmt = (iso?: string) => iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'

const ORDER_PILL: Record<Order['status'], string> = {
  open: 'bg-indigo-100 text-indigo-700', approved: 'bg-emerald-100 text-emerald-700',
  rejected: 'bg-red-100 text-red-700', cancelled: 'bg-gray-100 text-gray-500',
}
const ITEM_PILL: Record<Item['status'], string> = {
  pending: 'bg-amber-100 text-amber-700', approved: 'bg-emerald-100 text-emerald-700',
  rework: 'bg-amber-100 text-amber-700', rejected: 'bg-red-100 text-red-700',
}
const EVENT_LABEL: Record<string, string> = {
  raised: 'Raised', item_approved: 'Item approved', item_rework: 'Item sent for rework',
  item_rejected: 'Item rejected', item_resubmitted: 'Item resubmitted', approved: 'Approved',
  rejected: 'Rejected', cancelled: 'Cancelled', expense_created: 'Expense draft created', reminder_sent: 'Reminder sent',
}

// Lab-test ORDERS — commission independent reports, approved per item by a plant_manager, then hand
// off to the expense flow. Requestors (quality_manager + managers) raise + fix reworked items; the
// plant_manager approves/reworks/rejects each item.
export default function LabOrdersPage() {
  const { user } = useAuth()
  const roles = user?.roles ?? []
  const canApprove = roles.includes('plant_manager')
  const uid = user?.uid ?? ''
  const [orders, setOrders] = useState<Order[]>([])
  const [tab, setTab] = useState<'open' | 'all'>('open')
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [raising, setRaising] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setOrders((await apiGet<{ orders: Order[] }>(`/lab-orders${tab === 'all' ? '' : '?status=open'}`)).orders)
      setErr(null)
    } catch (e) { setErr(apiErrorMessage(e)) } finally { setLoading(false) }
  }, [tab])
  useEffect(() => { load() }, [load])

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <h1 className="text-xl font-bold">Lab Orders</h1>
        <button onClick={() => setRaising(true)}
          className="bg-gray-900 text-white rounded-lg px-3 py-2 text-sm font-medium flex items-center gap-1.5 shrink-0">
          <Plus className="w-4 h-4" /> New order
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-4">
        Commission independent lab reports. A plant manager approves each item; approved items become an expense draft to file.
      </p>

      <div className="flex gap-1.5 mb-4">
        {(['open', 'all'] as const).map(t => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium border ${tab === t ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>
            {t === 'open' ? 'Open' : 'All'}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}
      {!loading && !err && orders.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <FlaskConical className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">No lab orders here.</div>
        </div>
      )}

      <div className="space-y-2">
        {orders.map(o => (
          <OrderCard key={o._id} order={o} canApprove={canApprove} uid={uid} onChanged={load} />
        ))}
      </div>

      {raising && <NewOrderModal onClose={() => setRaising(false)} onSaved={() => { setRaising(false); load() }} />}
    </div>
  )
}

function OrderCard({ order, canApprove, uid, onChanged }: { order: Order; canApprove: boolean; uid: string; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Item | null>(null)
  const isRequestor = order.requestedBy === uid
  const total = order.items.reduce((s, i) => s + (i.cost || 0), 0)

  const cancel = async () => {
    try { await apiPost(`/lab-orders/${order._id}/cancel`, {}); onChanged() }
    catch (e) { if (apiErrorCode(e) === 'not_cancellable') onChanged() }
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-3">
      <div className="flex items-center gap-2">
        <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${ORDER_PILL[order.status]}`}>{order.status === 'open' ? 'Awaiting approval' : order.status}</span>
        <div className="min-w-0 flex-1 text-xs text-gray-400">
          #{order._id.slice(-6)} · {order.requestedByName || 'requestor'} · {fmt(order.requestedAt)}
        </div>
        <div className="text-sm font-bold tabular-nums shrink-0">{rupees(order.status === 'approved' ? order.approvedTotal : total)}</div>
      </div>
      {order.notes && <div className="text-sm text-gray-600 mt-1.5">{order.notes}</div>}
      {order.quotationFiles && order.quotationFiles.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-1.5">
          {order.quotationFiles.map((f, i) => (
            <a key={i} href={f.url} target="_blank" rel="noreferrer" className="text-xs text-blue-600">Quotation {order.quotationFiles!.length > 1 ? i + 1 : ''}</a>
          ))}
        </div>
      )}

      {order.status === 'approved' && (
        <div className="mt-2 text-sm bg-emerald-50 border border-emerald-200 rounded-lg p-2 text-emerald-800">
          Approved for {rupees(order.approvedTotal)}. {isRequestor
            ? <>Next: <Link to="/expenses" className="font-semibold underline">file the expense</Link> — a draft is waiting.</>
            : 'The requestor has an expense draft to file.'}
        </div>
      )}

      <div className="mt-2 space-y-1.5">
        {order.items.map(it => (
          <div key={it._id} className="border border-gray-100 rounded-lg p-2">
            <div className="flex items-center gap-2">
              <span className={`text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${ITEM_PILL[it.status]}`}>{it.status}</span>
              <div className="min-w-0 flex-1 text-sm">{it.description || it.products.join(', ') || 'Lab report'}</div>
              <div className="text-sm tabular-nums shrink-0">{rupees(it.cost)}</div>
            </div>
            {it.products.length > 0 && <div className="text-[11px] text-gray-400 mt-0.5">Covers: {it.products.join(', ')}</div>}
            {(it.status === 'rework' || it.status === 'rejected') && it.reviewReason && (
              <div className="text-[12px] text-amber-700 mt-1">“{it.reviewReason}”</div>
            )}
            {/* Approver controls */}
            {order.status === 'open' && canApprove && it.status === 'pending' && (
              <ItemReview orderId={order._id} item={it} onChanged={onChanged} />
            )}
            {/* Requestor fixes a reworked item */}
            {order.status === 'open' && it.status === 'rework' && isRequestor && (
              <button onClick={() => setEditing(it)} className="mt-1.5 text-xs font-medium text-indigo-600 border border-indigo-200 rounded-lg px-2.5 py-1">Fix & resubmit</button>
            )}
          </div>
        ))}
      </div>

      <div className="flex items-center gap-3 mt-2">
        {order.status === 'open' && (isRequestor || canApprove) && (
          <button onClick={cancel} className="text-xs text-gray-500 hover:text-red-600">Cancel order</button>
        )}
        {order.timeline && order.timeline.length > 0 && (
          <button onClick={() => setOpen(v => !v)} className="text-xs text-gray-500 hover:text-gray-700 flex items-center gap-1 ml-auto">
            {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />} History
          </button>
        )}
      </div>
      {open && order.timeline && (
        <ol className="mt-2 border-l border-gray-200 pl-3 space-y-1">
          {order.timeline.map((t, i) => (
            <li key={i} className="text-xs text-gray-500">
              <span className="font-medium text-gray-600">{EVENT_LABEL[t.event] ?? t.event}</span>
              {t.byName ? ` · ${t.byName}` : ''} · {fmt(t.at)}{t.note ? <div>“{t.note}”</div> : null}
            </li>
          ))}
        </ol>
      )}

      {editing && <EditItemModal orderId={order._id} item={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged() }} />}
    </div>
  )
}

function ItemReview({ orderId, item, onChanged }: { orderId: string; item: Item; onChanged: () => void }) {
  const [mode, setMode] = useState<'rework' | 'reject' | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const decide = async (decision: 'approve' | 'rework' | 'reject', r?: string) => {
    setBusy(true)
    try { await apiPost(`/lab-orders/${orderId}/items/${item._id}/review`, { decision, reason: r }); onChanged() }
    catch (e) { if (apiErrorCode(e) === 'not_reviewable') onChanged() }
    finally { setBusy(false) }
  }
  if (mode) return (
    <div className="mt-2">
      <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} autoFocus
        placeholder={mode === 'reject' ? 'Why reject this item?' : 'What should the requestor change?'}
        className="w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
      <div className="flex gap-2 mt-1.5">
        <button onClick={() => { setMode(null); setReason('') }} className="flex-1 border border-gray-200 rounded-lg py-1.5 text-xs">Cancel</button>
        <button disabled={!reason.trim() || busy} onClick={() => decide(mode, reason.trim())}
          className={`flex-1 text-white rounded-lg py-1.5 text-xs disabled:opacity-50 ${mode === 'reject' ? 'bg-red-600' : 'bg-amber-500'}`}>
          {mode === 'reject' ? 'Reject item' : 'Send for rework'}
        </button>
      </div>
    </div>
  )
  return (
    <div className="flex gap-2 mt-2">
      <button disabled={busy} onClick={() => decide('approve')}
        className="flex-1 bg-emerald-600 text-white rounded-lg py-1.5 text-xs hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1">
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null} Approve
      </button>
      <button onClick={() => setMode('rework')} className="flex-1 bg-amber-500 text-white rounded-lg py-1.5 text-xs">Rework</button>
      <button onClick={() => setMode('reject')} className="flex-1 bg-red-600 text-white rounded-lg py-1.5 text-xs">Reject</button>
    </div>
  )
}

// ── raise a new order ─────────────────────────────────────────────────────────────
interface DraftItem { products: string[]; description: string; cost: number | '' }

function NewOrderModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [products, setProducts] = useState<string[]>([])
  const [items, setItems] = useState<DraftItem[]>([{ products: [], description: '', cost: '' }])
  const [notes, setNotes] = useState('')
  const [files, setFiles] = useState<LabFile[]>([])
  const [uploading, setUploading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    apiGet<any[]>('/product-config').then(c => setProducts((c ?? []).map(x => String(x.productKey)).sort())).catch(() => {})
  }, [])

  const setItem = (i: number, patch: Partial<DraftItem>) => setItems(items.map((it, idx) => idx === i ? { ...it, ...patch } : it))
  const toggleProduct = (i: number, p: string) => setItem(i, { products: items[i].products.includes(p) ? items[i].products.filter(x => x !== p) : [...items[i].products, p] })

  const addFiles = async (picked: File[]) => {
    if (!picked.length) return
    setUploading(true); setErr(null)
    try {
      const room = MAX_PHOTOS - files.length
      const added: LabFile[] = []
      for (const f of picked.slice(0, room)) added.push({ url: await uploadPhoto(f, orgId, 'lab-reports'), name: f.name })
      setFiles(prev => [...prev, ...added])
    } catch { setErr('Upload failed.') } finally { setUploading(false) }
  }

  const submit = async () => {
    const clean = items
      .filter(it => it.products.length || it.description.trim())
      .map(it => ({ products: it.products, description: it.description.trim(), cost: it.cost === '' ? 0 : Number(it.cost) }))
    if (!clean.length) { setErr('Add at least one line (a product or a description).'); return }
    setBusy(true); setErr(null)
    try {
      await apiPost('/lab-orders', { items: clean, notes: notes.trim(), quotationFiles: files })
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg sm:rounded-xl rounded-t-xl max-h-[92vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-bold mb-3">New lab order</h2>
        <div className="space-y-3">
          {items.map((it, i) => (
            <div key={i} className="border border-gray-200 rounded-lg p-2.5 space-y-2">
              <div className="flex items-start gap-2">
                <input value={it.description} onChange={e => setItem(i, { description: e.target.value })}
                  placeholder="Test / report description (e.g. Nutrition panel, FSSAI heavy metals)"
                  className="flex-1 border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
                <input type="number" min={0} value={it.cost} onChange={e => setItem(i, { cost: e.target.value === '' ? '' : Number(e.target.value) })}
                  placeholder="₹ cost" className="w-24 border border-gray-200 rounded-lg px-2 py-2 text-sm tabular-nums" />
                {items.length > 1 && (
                  <button onClick={() => setItems(items.filter((_, idx) => idx !== i))} className="p-2 text-gray-400 hover:text-red-600"><X className="w-4 h-4" /></button>
                )}
              </div>
              <div>
                <div className="text-[11px] text-gray-500 mb-1">Products this report covers</div>
                <div className="flex flex-wrap gap-1.5">
                  {products.map(p => (
                    <button key={p} type="button" onClick={() => toggleProduct(i, p)}
                      className={`text-xs px-2 py-1 rounded-full border ${it.products.includes(p) ? 'bg-gray-900 text-white border-gray-900' : 'border-gray-200 text-gray-700'}`}>{p}</button>
                  ))}
                  {!products.length && <span className="text-xs text-gray-400">No products configured.</span>}
                </div>
              </div>
            </div>
          ))}
          <button onClick={() => setItems([...items, { products: [], description: '', cost: '' }])}
            className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> Add item</button>

          <label className="block text-sm">
            <span className="text-gray-600 text-xs">Notes (optional)</span>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} className="mt-1 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
          </label>

          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <label className={`rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 ${uploading || files.length >= MAX_PHOTOS ? 'opacity-40' : 'cursor-pointer'}`}>
                {files.length ? 'Add another' : 'Attach quotation (optional, PDF / image)'}
                <input type="file" accept="application/pdf,image/*" multiple hidden disabled={uploading || files.length >= MAX_PHOTOS}
                  onChange={e => { void addFiles(Array.from(e.target.files ?? [])); e.target.value = '' }} />
              </label>
              {uploading && <span className="text-xs text-gray-500">Uploading…</span>}
            </div>
            {files.length > 0 && (
              <ul className="space-y-1 mt-1.5">
                {files.map((f, i) => (
                  <li key={f.url} className="flex items-center gap-2 text-xs">
                    <a href={f.url} target="_blank" rel="noreferrer" className="text-green-700 truncate max-w-[16rem]">✓ {f.name || 'document'}</a>
                    <button onClick={() => setFiles(files.filter((_, idx) => idx !== i))} className="text-red-600">Remove</button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {err && <div className="text-sm text-red-600">{err}</div>}
          <div className="flex gap-2 pt-1">
            <button onClick={onClose} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
            <button onClick={submit} disabled={busy || uploading}
              className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
              {busy ? 'Raising…' : 'Raise order'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function EditItemModal({ orderId, item, onClose, onSaved }: { orderId: string; item: Item; onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth()
  const [products, setProducts] = useState<string[]>([])
  const [chosen, setChosen] = useState<string[]>(item.products)
  const [description, setDescription] = useState(item.description)
  const [cost, setCost] = useState<number | ''>(item.cost)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  void user
  useEffect(() => {
    apiGet<any[]>('/product-config').then(c => setProducts((c ?? []).map(x => String(x.productKey)).sort())).catch(() => {})
  }, [])
  const save = async () => {
    setBusy(true); setErr(null)
    try {
      await apiPatch(`/lab-orders/${orderId}/items/${item._id}`, { products: chosen, description: description.trim(), cost: cost === '' ? 0 : Number(cost) })
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-md sm:rounded-xl rounded-t-xl max-h-[90vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-bold mb-1">Fix item</h2>
        {item.reviewReason && <div className="text-[13px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2 mb-3">“{item.reviewReason}”</div>}
        <div className="space-y-3">
          <input value={description} onChange={e => setDescription(e.target.value)} placeholder="Description"
            className="w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
          <input type="number" min={0} value={cost} onChange={e => setCost(e.target.value === '' ? '' : Number(e.target.value))}
            placeholder="₹ cost" className="w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm tabular-nums" />
          <div>
            <div className="text-[11px] text-gray-500 mb-1">Products covered</div>
            <div className="flex flex-wrap gap-1.5">
              {products.map(p => (
                <button key={p} type="button" onClick={() => setChosen(chosen.includes(p) ? chosen.filter(x => x !== p) : [...chosen, p])}
                  className={`text-xs px-2 py-1 rounded-full border ${chosen.includes(p) ? 'bg-gray-900 text-white border-gray-900' : 'border-gray-200 text-gray-700'}`}>{p}</button>
              ))}
            </div>
          </div>
          {err && <div className="text-sm text-red-600">{err}</div>}
          <div className="flex gap-2 pt-1">
            <button onClick={onClose} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
            <button onClick={save} disabled={busy} className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
              {busy ? 'Saving…' : 'Resubmit'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
