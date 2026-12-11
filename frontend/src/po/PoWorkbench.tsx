import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiDelete, BASE_URL } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { auth } from '../firebase'
import { uploadReceiptPhoto } from './receiptUpload'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import type { Role } from '../auth/AuthContext'

// Shared purchase-order workbench used by all four goods types (packing, raw, intermediate,
// white-label). It owns the entire PO lifecycle UI — date-filtered history, ad-hoc raise, draft
// editing, role-aware submit/approve, reject (hard delete), PDF download and the approval trail —
// so the four pages stay in lockstep. Per-type differences (labels, endpoints, line-item source,
// low-stock generation, receive flow) come in through the `config` prop.

// Only the plant manager approves material/vendor POs. Inventory managers still raise POs, edit their
// own drafts, download the PO PDF and receive goods — so those "stock manager" abilities stay on the
// wider set while approval is plant-manager-only.
const APPROVER_ROLES: Role[] = ['plant_manager']
const STOCK_MANAGER_ROLES: Role[] = ['plant_manager', 'inventory_manager', 'quality_manager']

export type PoStatus =
  | 'draft' | 'pending_approval' | 'approved' | 'sent' | 'partially_received' | 'received' | 'closed'

export interface PoLine { materialId: string; qtyOrdered: number; qtyReceived: number; estUnitCost?: number; unitCost?: number; gstRate?: number }

// Line value incl. GST, using the actual cost when present else the estimate.
const lineValue = (l: { qtyOrdered?: number; estUnitCost?: number; unitCost?: number; gstRate?: number }) => {
  const cost = Number(l.unitCost ?? l.estUnitCost) || 0
  return (Number(l.qtyOrdered) || 0) * cost * (1 + (Number(l.gstRate) || 0) / 100)
}
const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
export interface Po {
  _id: string
  poNumber: string
  vendorId: { _id?: string; name: string } | null
  status: PoStatus
  lines: PoLine[]
  createdAt: string
  createdBy?: string
  createdByName?: string
  approvedByName?: string
  approvedAt?: string
  receivedByName?: string
  receivedAt?: string
  closeReason?: 'fully_received' | 'short_closed'
  closedByName?: string
  closedAt?: string
  receipts?: {
    _id?: string; photoUrl: string; receivedByName?: string; receivedAt?: string
    lines?: { index: number; materialId: string; qty: number; unitCost?: number }[]
    reversedAt?: string; reversedBy?: string
  }[]
}
export interface PoItem {
  id: string; name: string
  unit?: string
  onHand?: number
  status?: 'ok' | 'amber' | 'red' | 'out'
  parLevel?: number
  preferredVendorId?: string
  // Default ₹/unit + GST% from the item's config — pre-fills a new cart row so users don't re-key
  // the price every PO (still editable per line). Omitted ⇒ the row starts blank as before.
  defaultCost?: number
  defaultGst?: number
}
interface Vendor { _id: string; name: string }

// One editable row in the multi-item PO builder.
interface CartRow { itemId: string; vendorId: string; qty: string; cost: string; gst: string }
const STOCK_PILL: Record<string, string> = {
  ok: 'bg-surface-alt text-ink-soft', amber: 'bg-warn-soft text-warn',
  red: 'bg-bad-soft text-bad', out: 'bg-bad-soft text-bad font-bold',
}

export interface PoWorkbenchConfig {
  title: string
  // API path (under /api) for the PO collection, e.g. '/raw-materials/po'. All actions derive from it:
  //   GET base?from&to · POST base/adhoc · PATCH base/:id · POST base/:id/submit · POST base/:id/approve
  //   DELETE base/:id · GET base/:id/pdf
  apiBase: string
  links?: { href: string; label: string; primary?: boolean }[]
  loadItems: () => Promise<PoItem[]>   // line-item options; also feeds the id→name map
  itemNoun?: string                    // singular noun for the picker, e.g. 'material' | 'SKU'
  qtyLabel?: string                    // e.g. 'Qty' | 'Units'
  generateDraftsEndpoint?: string      // present ⇒ show the "generate from low stock" button
  richStock?: boolean                  // raw + packing: loadItems carries on-hand/status/par/preferred
                                       // vendor, so the builder shows stock, status, and a suggested qty
  // Inline receive against an approved PO (managers only), POSTing to `${apiBase}/:id/receive`:
  //   'qty'        → per-line qty (packing / raw / intermediate)
  //   'whitelabel' → per-line qty + batch code (white-label FG receipt)
  // Omit to hide receiving.
  receiveMode?: 'qty' | 'whitelabel'
  receiveHint?: string                 // small caption under the receive panel
}

type Preset = 'today' | 'yesterday' | '7d' | '30d' | '90d' | 'custom'
const PRESETS: { key: Preset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
  { key: '90d', label: 'Last 90 days' },
  { key: 'custom', label: 'Custom' },
]

const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
const endOfDay = (d: Date) => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x }
const daysAgo = (n: number) => { const x = new Date(); x.setDate(x.getDate() - n); return x }

// Presets resolve to a local-time (IST for the user) window, sent as ISO strings.
function rangeFor(preset: Preset, from: string, to: string): { from?: string; to?: string } {
  switch (preset) {
    case 'today': return { from: startOfDay(new Date()).toISOString(), to: endOfDay(new Date()).toISOString() }
    case 'yesterday': return { from: startOfDay(daysAgo(1)).toISOString(), to: endOfDay(daysAgo(1)).toISOString() }
    case '7d': return { from: startOfDay(daysAgo(6)).toISOString(), to: endOfDay(new Date()).toISOString() }
    case '30d': return { from: startOfDay(daysAgo(29)).toISOString(), to: endOfDay(new Date()).toISOString() }
    case '90d': return { from: startOfDay(daysAgo(89)).toISOString(), to: endOfDay(new Date()).toISOString() }
    case 'custom': return {
      from: from ? startOfDay(new Date(from)).toISOString() : undefined,
      to: to ? endOfDay(new Date(to)).toISOString() : undefined,
    }
  }
}

const STATUS_PILL: Record<PoStatus, { cls: string; label: string }> = {
  draft: { cls: 'bg-warn-soft text-warn', label: 'draft' },
  pending_approval: { cls: 'bg-accent-soft text-accent', label: 'awaiting approval' },
  approved: { cls: 'bg-accent-soft text-accent', label: 'approved' },
  sent: { cls: 'bg-good-soft text-good', label: 'sent' },
  partially_received: { cls: 'bg-warn-soft text-warn', label: 'partial' },
  received: { cls: 'bg-good-soft text-good', label: 'received' },
  closed: { cls: 'bg-surface-alt text-ink-soft', label: 'closed' },
}

async function downloadPdf(apiBase: string, poId: string, poNumber: string) {
  const user = auth.currentUser
  if (!user) throw new Error('Not authenticated')
  const token = await user.getIdToken()
  const res = await fetch(`${BASE_URL}/api${apiBase}/${poId}/pdf`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(await res.text())
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url; a.download = `${poNumber}.pdf`
  document.body.appendChild(a); a.click(); a.remove()
  URL.revokeObjectURL(url)
}

const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })

// Inline "record receipt" against an approved PO — closes the loop by booking goods into stock and
// advancing the PO's qtyReceived/status. 'qty' = simple per-line quantity; 'whitelabel' also needs
// the batch code printed on the incoming FG. Managers only (receiving is manager-gated server-side).
function ReceivePanel({ po, apiBase, mode, reload, nameMap, hint, orgId, onDone, onPartial, prefill, prefillNonce, onPrefillApplied }: {
  po: Po; apiBase: string; mode: 'qty' | 'whitelabel'; reload: () => void; nameMap: Map<string, string>; hint?: string
  orgId?: string; onDone?: (msg: string) => void
  // Fired after a receipt that left the PO short (status still partially_received), with the qty still
  // outstanding — the parent uses it to ask "close now, or keep open for a later delivery?".
  onPartial?: (outstanding: number) => void
  // Seeds the form from a receipt being edited (reverse-then-re-receive). `prefillNonce` bumps on
  // every "Edit" click so the effect re-applies even if the same receipt is edited twice in a row.
  // `onPrefillApplied` tells the parent to clear its prefill once consumed — this panel unmounts
  // whenever the PO leaves approved/sent/partially_received (e.g. a later full receive) and can
  // remount later (e.g. an unrelated plain Reverse drops the PO back to partially_received); without
  // clearing, a stale prefill would silently reseed that later, unrelated form.
  prefill?: { index: number; qty: number; unitCost?: number }[]; prefillNonce?: number
  onPrefillApplied?: () => void
}) {
  const [qtys, setQtys] = useState<Record<number, string>>({})
  const [batches, setBatches] = useState<Record<number, string>>({})
  const [costs, setCosts] = useState<Record<number, string>>({})
  const [photos, setPhotos] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Idempotency token for this receive event — stable across a double-click/retry (including the
  // over-receipt confirm re-post below), refreshed once the event resolves (success, or a fresh
  // edit-prefill) so the *next* receipt is a distinct event.
  const [receiptToken, setReceiptToken] = useState(() => crypto.randomUUID())

  // Prefill each line's ₹/unit from the actual cost (if a prior partial receipt set it) else the
  // estimate entered at raise — so the user only edits when the price actually changed, instead of
  // re-keying every price. Reseeds when switching PO or after a receipt advances the lines.
  const seedCosts = useCallback(() => {
    const seed: Record<number, string> = {}
    ;(po.lines ?? []).forEach((l, i) => { const c = l.unitCost ?? l.estUnitCost; if (c != null) seed[i] = String(c) })
    return seed
  }, [po])
  useEffect(() => { setCosts(seedCosts()); setReceiptToken(crypto.randomUUID()) }, [po._id])   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!prefill || !prefill.length) return
    const q: Record<number, string> = {}; const c: Record<number, string> = {}
    prefill.forEach(l => { q[l.index] = String(l.qty); if (l.unitCost != null) c[l.index] = String(l.unitCost) })
    setQtys(q); setCosts(c); setReceiptToken(crypto.randomUUID())
    // Consume it immediately — one Edit click should seed the form exactly once, and never again on
    // a later, unrelated mount of this panel (see onPrefillApplied doc above).
    onPrefillApplied?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillNonce])

  // POSTs the receive, transparently handling the server's over-receipt confirmation round-trip:
  // a 409 { error: 'over_receipt_confirm_required', overLines } asks the user to confirm before we
  // re-post the SAME payload + receiptToken with confirmOverReceipt: true (so it lands as one event).
  const postReceive = async (
    payload: { index: number; qty: number; batchCode?: string; cost?: number }[],
    receiptPhotos: string[],
    received: { qty: number }[],
    confirmOverReceipt: boolean,
  ): Promise<void> => {
    try {
      const r = await apiPost<{ status?: string }>(`${apiBase}/${po._id}/receive`,
        { received: payload, receiptPhotos, receiptToken, ...(confirmOverReceipt ? { confirmOverReceipt: true } : {}) })
      setQtys({}); setBatches({}); setCosts(seedCosts()); setPhotos([]); setReceiptToken(crypto.randomUUID())
      const units = received.reduce((s, x) => s + x.qty, 0)
      const closed = r.status === 'closed'
      onDone?.(`${po.poNumber}: recorded ${units} unit${units === 1 ? '' : 's'} into stock${closed ? ' — PO fully received & closed' : ''}.`)
      reload()
      // Short receipt → ask the parent whether to close now or keep the PO open for the balance.
      if (!closed && r.status === 'partially_received' && onPartial) {
        const addByIdx: Record<number, number> = {}
        payload.forEach(p => { addByIdx[p.index] = (addByIdx[p.index] ?? 0) + p.qty })
        const outstanding = (po.lines ?? []).reduce(
          (s, l, i) => s + Math.max(0, (l.qtyOrdered || 0) - ((l.qtyReceived || 0) + (addByIdx[i] ?? 0))), 0)
        onPartial(outstanding)
      }
    } catch (e: unknown) {
      if (!confirmOverReceipt && e instanceof Error) {
        let parsed: { error?: string; overLines?: number[] } | null = null
        try { parsed = JSON.parse(e.message) } catch { /* not a JSON error body — fall through */ }
        if (parsed?.error === 'over_receipt_confirm_required') {
          const overLines = parsed.overLines ?? []
          const lines = overLines.map(i => i + 1).join(', ')
          if (window.confirm(`This receives more than ordered on line${overLines.length === 1 ? '' : 's'} ${lines}. Record the over-shipment anyway?`)) {
            return postReceive(payload, receiptPhotos, received, true)
          }
          return
        }
      }
      throw e
    }
  }

  const record = async () => {
    setErr(null)
    const received = (po.lines ?? [])
      .map((_, idx) => ({ index: idx, qty: Number(qtys[idx]) || 0, batchCode: (batches[idx] ?? '').trim(),
        cost: costs[idx] !== undefined && costs[idx] !== '' ? Number(costs[idx]) : undefined }))
      .filter(r => r.qty > 0)
    if (received.length === 0) { setErr('Enter at least one received qty.'); return }
    if (mode === 'whitelabel' && received.some(r => !r.batchCode)) { setErr('Batch code is required for each received line.'); return }
    if (!photos.length) { setErr('Attach at least one photo of the receipt/challan to record it.'); return }
    const payload = received.map(r => ({
      index: r.index, qty: r.qty,
      ...(mode === 'whitelabel' ? { batchCode: r.batchCode } : {}),
      ...(r.cost != null && r.cost >= 0 ? { cost: r.cost } : {}),
    }))
    setBusy(true)
    try {
      // Upload serially, not Promise.all: floor uploads run on flaky mobile data and one failure
      // shouldn't discard the photos that already landed.
      const receiptPhotos: string[] = []
      for (const f of photos) receiptPhotos.push(await uploadReceiptPhoto(f, orgId ?? ''))
      await postReceive(payload, receiptPhotos, received, false)
    }
    catch (e: unknown) { setErr(e instanceof Error ? e.message : 'Failed to receive.') }
    finally { setBusy(false) }
  }

  return (
    <div className="border border-line-soft rounded-lg p-3 space-y-3 mt-1">
      <p className="text-xs font-semibold text-ink-soft uppercase tracking-wide">Record receipt</p>
      <div className="space-y-2">
        {(po.lines ?? []).map((line, idx) => (
          <div key={idx} className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-xs text-ink-soft truncate">{nameMap.get(line.materialId) ?? line.materialId}</span>
              <span className="text-xs text-ink-faint tabular-nums whitespace-nowrap">{line.qtyReceived}/{line.qtyOrdered}</span>
              <input type="number" min={0} placeholder="qty" value={qtys[idx] ?? ''}
                onChange={e => setQtys(p => ({ ...p, [idx]: e.target.value }))}
                className="w-16 border border-line rounded px-2 py-0.5 text-sm text-right tabular-nums" />
              <input type="number" min={0} step="0.01" placeholder="₹/unit"
                value={costs[idx] ?? ''} onChange={e => setCosts(p => ({ ...p, [idx]: e.target.value }))}
                title="Actual cost ₹/unit"
                className="w-24 border border-line rounded px-2 py-0.5 text-sm text-right tabular-nums" />
            </div>
            {mode === 'whitelabel' && (Number(qtys[idx]) || 0) > 0 && (
              <input value={batches[idx] ?? ''} onChange={e => setBatches(p => ({ ...p, [idx]: e.target.value }))}
                placeholder="Batch code on the incoming goods"
                className="w-full border border-line rounded px-2 py-1 text-xs" />
            )}
          </div>
        ))}
      </div>
      {(() => {
        const total = (po.lines ?? []).reduce((s, line, idx) => {
          const q = Number(qtys[idx]) || 0
          if (q <= 0) return s
          const cost = costs[idx] !== undefined && costs[idx] !== '' ? Number(costs[idx]) : Number(line.estUnitCost) || 0
          return s + q * cost
        }, 0)
        return total > 0 ? <p className="text-xs text-ink-soft text-right font-medium">Receipt cost: {rupees(total)}</p> : null
      })()}
      {/* Receipt photo(s) — at least one required. Take live photos (camera) or choose files. */}
      <div className="space-y-1.5">
        <label className="block text-xs font-medium text-ink-soft">Receipt photo <span className="text-bad">*</span></label>
        <LocalPhotoPicker files={photos} onChange={p => { setPhotos(p); setErr(null) }} disabled={busy} />
        {!photos.length && <p className="text-[11px] text-ink-faint">Take a photo of the physical receipt, or attach one, to record.</p>}
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}
      <button onClick={record} disabled={busy || !photos.length}
        className="w-full bg-good text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
        {busy ? 'Recording…' : 'Record receipt'}</button>
      {hint && <p className="text-[11px] text-ink-faint">{hint}</p>}
    </div>
  )
}

// `embedded` renders the workbench as a section inside a host page (e.g. the intermediate /
// white-label intake pages) — no full-screen wrapper, a section heading instead of the page title,
// and no top nav links.
export default function PoWorkbench({ config, embedded }: { config: PoWorkbenchConfig; embedded?: boolean }) {
  const { user } = useAuth()
  const isApprover = APPROVER_ROLES.some(r => user?.roles.includes(r))
  const isStockManager = STOCK_MANAGER_ROLES.some(r => user?.roles.includes(r))
  const noun = config.itemNoun ?? 'item'
  const qtyLabel = config.qtyLabel ?? 'Qty'

  const [pos, setPos] = useState<Po[]>([])
  // Prior price data: the most recent price+GST each item was ordered at (actual received cost when
  // available, else the last estimate). Pre-fills new cart rows so users don't re-key prices.
  const [lastPrices, setLastPrices] = useState<Record<string, { cost: number; gst: number }>>({})
  const [nameMap, setNameMap] = useState<Map<string, string>>(new Map())
  const [items, setItems] = useState<PoItem[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [banner, setBanner] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)   // transient success (e.g. receipt recorded)

  // Date filter — default to last 7 days.
  const [preset, setPreset] = useState<Preset>('7d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')

  const [generating, setGenerating] = useState(false)
  const [genErr, setGenErr] = useState<string | null>(null)
  // Multi-item PO builder ("cart"): add several items, each with a vendor (defaults to preferred),
  // qty, ₹/unit and GST; Create Draft PO(s) groups them into one draft PO per vendor.
  const [cart, setCart] = useState<CartRow[]>([])
  const [search, setSearch] = useState('')
  const [cartBusy, setCartBusy] = useState(false)
  const [cartErr, setCartErr] = useState<string | null>(null)

  const [draftLines, setDraftLines] = useState<Record<string, PoLine[]>>({})
  const [busy, setBusy] = useState<string | null>(null)   // `${action}:${poId}` while a row action runs
  const [rowErr, setRowErr] = useState<Record<string, string>>({})

  // Price correction on a frozen PO — pending edits keyed by poId → line index → raw input string.
  // Kept as strings so a half-typed value ("1", "12.") doesn't round-trip through Number and fight the
  // caret; only what actually differs from the stored price is sent.
  const [priceEdits, setPriceEdits] = useState<Record<string, Record<number, string>>>({})

  // Receipt reverse/edit — keyed by receiptId (busy/err) and poId (edit prefill).
  const [receiptBusy, setReceiptBusy] = useState<string | null>(null)
  const [receiptErr, setReceiptErr] = useState<Record<string, string>>({})
  const [editPrefill, setEditPrefill] = useState<Record<string, { lines: { index: number; qty: number; unitCost?: number }[]; nonce: number }>>({})
  // Consumed by ReceivePanel's prefill effect right after it applies — see onPrefillApplied doc on
  // ReceivePanel for why a stale, un-cleared prefill is a correctness bug (SDD review, Task 11/12 fix).
  const clearEditPrefill = (poId: string) =>
    setEditPrefill(p => { if (!(poId in p)) return p; const rest = { ...p }; delete rest[poId]; return rest })

  const load = useCallback(async () => {
    setErr(null)
    try {
      const { from, to } = rangeFor(preset, customFrom, customTo)
      const qs = new URLSearchParams()
      if (from) qs.set('from', from)
      if (to) qs.set('to', to)
      const query = qs.toString() ? `?${qs.toString()}` : ''
      const [poRes, itemList, vendorRes] = await Promise.all([
        apiGet<{ pos: Po[]; lastPrices?: Record<string, { cost: number; gst: number }> }>(`${config.apiBase}${query}`),
        config.loadItems(),
        apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
      ])
      const loaded = poRes.pos ?? []
      setPos(loaded)
      setLastPrices(poRes.lastPrices ?? {})
      setItems(itemList)
      setNameMap(new Map(itemList.map(i => [i.id, i.name])))
      setVendors(vendorRes.vendors ?? [])
      const init: Record<string, PoLine[]> = {}
      for (const po of loaded) if (po.status === 'draft' || po.status === 'pending_approval') init[po._id] = (po.lines ?? []).map(l => ({ ...l }))
      setDraftLines(init)
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to load POs.')
    } finally { setLoading(false) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, customFrom, customTo, config.apiBase])

  useEffect(() => { load() }, [load])

  const generateDrafts = async () => {
    if (!config.generateDraftsEndpoint) return
    setGenErr(null); setGenerating(true)
    try { await apiPost(config.generateDraftsEndpoint); await load() }
    catch (e: unknown) { setGenErr(e instanceof Error ? e.message : 'Failed to generate drafts.') }
    finally { setGenerating(false) }
  }

  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items])
  // Suggested reorder qty = par − on-hand (negative when overstocked). null when stock/par unknown.
  const toOrder = (it?: PoItem): number | null =>
    it && it.parLevel != null && it.onHand != null ? it.parLevel - it.onHand : null
  const searchMatches = search.trim()
    ? items.filter(i => i.name.toLowerCase().includes(search.trim().toLowerCase()) && !cart.some(r => r.itemId === i.id)).slice(0, 8)
    : []

  const addToCart = (it: PoItem) => {
    const sug = toOrder(it)
    // Prefer the last actual PO price for this item; fall back to the item's config price.
    const lp = lastPrices[it.id]
    const cost = lp?.cost ?? it.defaultCost
    const gst = lp?.gst ?? it.defaultGst
    setCart(c => [...c, { itemId: it.id, vendorId: it.preferredVendorId ?? '', qty: sug != null && sug > 0 ? String(sug) : '',
      cost: cost != null ? String(cost) : '', gst: gst != null ? String(gst) : '' }])
    setSearch('')
  }
  const setRow = (i: number, patch: Partial<CartRow>) => setCart(c => c.map((r, idx) => idx === i ? { ...r, ...patch } : r))
  const removeRow = (i: number) => setCart(c => c.filter((_, idx) => idx !== i))

  // Create Draft PO(s): group the cart by vendor → one draft PO per vendor via the existing /adhoc.
  const createPos = async () => {
    setCartErr(null)
    if (cart.length === 0) { setCartErr(`Add at least one ${noun}.`); return }
    for (const r of cart) {
      if (!r.vendorId) { setCartErr(`Every ${noun} needs a vendor.`); return }
      if (!(Number(r.qty) > 0)) { setCartErr(`Every ${noun} needs a quantity greater than 0.`); return }
      if (!(Number(r.cost) > 0)) { setCartErr(`Every ${noun} needs a ₹/unit.`); return }
    }
    const byVendor = new Map<string, CartRow[]>()
    for (const r of cart) { const g = byVendor.get(r.vendorId) ?? []; g.push(r); byVendor.set(r.vendorId, g) }
    setCartBusy(true)
    try {
      for (const [vendorId, rows] of byVendor) {
        await apiPost(`${config.apiBase}/adhoc`, { vendorId, lines: rows.map(r => ({ materialId: r.itemId, qtyOrdered: Number(r.qty), estUnitCost: Number(r.cost), gstRate: Number(r.gst) || 0 })) })
      }
      const n = byVendor.size
      // A non-approver's create IS the raise: the backend parks it in pending_approval and emails the
      // approvers straight away, so there is no separate "Submit" step to prompt for.
      setCart([]); setBanner(isApprover
        ? `Created ${n} draft PO${n === 1 ? '' : 's'} (grouped by vendor). Review, submit or approve below.`
        : `Submitted ${n} PO${n === 1 ? '' : 's'} for approval (grouped by vendor). The approvers have been notified by email.`)
      await load()
    } catch (e: unknown) { setCartErr(e instanceof Error ? e.message : 'Failed to create POs.') }
    finally { setCartBusy(false) }
  }

  // Plain-text PO for pasting into WhatsApp/email to a vendor (approved stage).
  const copyText = async (po: Po) => {
    const rows = (po.lines ?? []).map(l => {
      const cost = l.unitCost ?? l.estUnitCost
      return `• ${nameMap.get(l.materialId) ?? l.materialId} — ${l.qtyOrdered}${cost != null ? ` @ ₹${cost}` : ''}${l.gstRate ? ` +${l.gstRate}% GST` : ''}`
    }).join('\n')
    const total = rupees((po.lines ?? []).reduce((s, l) => s + lineValue(l), 0))
    const text = `${config.title}\nPO ${po.poNumber}\nVendor: ${po.vendorId?.name ?? '—'}\nDate: ${fmtDate(po.createdAt)}\n\n${rows}\n\nTotal (incl. GST): ${total}`
    try {
      await navigator.clipboard.writeText(text)
      setFlash('PO copied to clipboard'); window.setTimeout(() => setFlash(null), 4000)
    } catch { setBanner('Copy failed — your browser blocked clipboard access.') }
  }

  const updateLineQty = (poId: string, idx: number, qty: number) =>
    setDraftLines(prev => ({ ...prev, [poId]: (prev[poId] ?? []).map((l, i) => i === idx ? { ...l, qtyOrdered: qty } : l) }))
  const updateLineCost = (poId: string, idx: number, cost: number) =>
    setDraftLines(prev => ({ ...prev, [poId]: (prev[poId] ?? []).map((l, i) => i === idx ? { ...l, estUnitCost: cost } : l) }))
  const updateLineGst = (poId: string, idx: number, gst: number) =>
    setDraftLines(prev => ({ ...prev, [poId]: (prev[poId] ?? []).map((l, i) => i === idx ? { ...l, gstRate: gst } : l) }))

  const runRow = async (action: string, poId: string, fn: () => Promise<unknown>) => {
    setRowErr(p => ({ ...p, [poId]: '' })); setBanner(null); setBusy(`${action}:${poId}`)
    try { return await fn() }
    catch (e: unknown) { setRowErr(p => ({ ...p, [poId]: e instanceof Error ? e.message : `Failed to ${action}.` })); throw e }
    finally { setBusy(null) }
  }

  // Quantities freeze at approval and a wrong one is caught on the floor; a wrong PRICE only shows up
  // when the ₹ lands in Payables, long after that. Approvers can still fix that one field — the server
  // rewrites the line, the lot cost and the payable's amount, and moves nothing else.
  const setPriceEdit = (poId: string, idx: number, value: string) =>
    setPriceEdits(p => ({ ...p, [poId]: { ...(p[poId] ?? {}), [idx]: value } }))

  const pendingPrices = (po: Po) =>
    Object.entries(priceEdits[po._id] ?? {})
      .map(([i, v]) => ({ index: Number(i), unitCost: Number(v) }))
      .filter(({ index, unitCost }) => {
        const line = (po.lines ?? [])[index]
        return line != null && Number.isFinite(unitCost) && unitCost > 0
          && unitCost !== Number(line.unitCost ?? line.estUnitCost)
      })

  const correctPrices = (po: Po) => {
    const prices = pendingPrices(po)
    if (prices.length === 0) return Promise.resolve()
    const n = prices.length
    if (!window.confirm(`Correct ${n} price${n === 1 ? '' : 's'} on ${po.poNumber}?\n\nThis restates what we owe the vendor (and the cost on any stock these lines booked). Quantities and the PO's status are untouched.`)) return Promise.resolve()
    return runRow('correct prices', po._id, async () => {
      const r = await apiPost<{ amount: number }>(`${config.apiBase}/${po._id}/prices`, { prices })
      setPriceEdits(p => { const rest = { ...p }; delete rest[po._id]; return rest })
      await load()
      setFlash(`Prices corrected — payable for ${po.poNumber} restated to ${rupees(r.amount)}.`)
      window.setTimeout(() => setFlash(null), 6000)
    }).catch(() => {})
  }

  const saveLines = (poId: string) =>
    runRow('save', poId, async () => { await apiPatch(`${config.apiBase}/${poId}`, { lines: draftLines[poId] ?? [] }); await load() }).catch(() => {})

  const submitPo = (poId: string) =>
    runRow('submit', poId, async () => {
      const r = await apiPost<{ status: string; message?: string }>(`${config.apiBase}/${poId}/submit`)
      if (r.message) setBanner(r.message)
      await load()
    }).catch(() => {})

  const approvePo = (poId: string) =>
    runRow('approve', poId, async () => {
      // Persist any edited line prices/qtys before approving so the server sees the estimate.
      if (draftLines[poId]) await apiPatch(`${config.apiBase}/${poId}`, { lines: draftLines[poId] })
      try { await apiPost(`${config.apiBase}/${poId}/approve`) }
      catch (e: unknown) {
        const msg = e instanceof Error ? e.message : ''
        throw new Error(/price_required/.test(msg) ? 'Every line needs a ₹/unit before you can approve.' : msg)
      }
      await load()
    }).catch(() => {})

  const rejectPo = (poId: string) => {
    if (!window.confirm('Reject and permanently delete this draft PO? This cannot be undone.')) return Promise.resolve()
    return runRow('reject', poId, async () => { await apiDelete(`${config.apiBase}/${poId}`); await load() }).catch(() => {})
  }

  const download = (po: Po) =>
    runRow('download', po._id, () => downloadPdf(config.apiBase, po._id, po.poNumber)).catch(() => {})

  // Short-close: move a receivable PO to the terminal 'closed' state (server writes closeReason
  // 'short_closed' and finalises the payable at what was received).
  const closePo = (poId: string) =>
    runRow('close', poId, async () => { await apiPost(`${config.apiBase}/${poId}/close`); await load() }).catch(() => {})

  // Confirm before short-closing. `justReceived` frames it as the follow-up to a partial receipt
  // ("close now or keep open for the balance?"); otherwise it's a standing "close this PO out" action.
  const closeWithConfirm = (po: Po, outstanding: number, justReceived: boolean) => {
    const u = `${outstanding} unit${outstanding === 1 ? '' : 's'}`
    const msg = justReceived
      ? `Receipt recorded — ${u} still outstanding on ${po.poNumber}.\n\nOK: close the PO now (no more expected).\nCancel: keep it open for a later delivery.`
      : outstanding > 0
        ? `Close ${po.poNumber}? ${u} ordered but not yet received will be written off — the PO moves to Closed and won't accept more receipts.`
        : `Close ${po.poNumber}? Nothing has been received — it will be closed with no goods booked.`
    if (window.confirm(msg)) closePo(po._id)
  }

  const outstandingOf = (po: Po) =>
    (po.lines ?? []).reduce((s, l) => s + Math.max(0, (l.qtyOrdered || 0) - (l.qtyReceived || 0)), 0)

  // Reverses a goods receipt (undoes the qty/lot it booked). Pass `thenEditLines` to chain into
  // "Edit": reverse first, then reopen the receive panel pre-filled from the reversed receipt's
  // lines with a fresh idempotency token (this is the simplest correct implementation of Edit —
  // there's no separate "amend a receipt" endpoint, so edit = reverse + re-receive).
  const reverseReceipt = async (
    poId: string, receiptId: string,
    thenEditLines?: { index: number; qty: number; unitCost?: number }[],
  ) => {
    setReceiptErr(p => ({ ...p, [receiptId]: '' })); setReceiptBusy(`reverse:${receiptId}`)
    try {
      await apiPost(`${config.apiBase}/${poId}/receipts/${receiptId}/reverse`)
      await load()
      if (thenEditLines) {
        setEditPrefill(p => ({ ...p, [poId]: { lines: thenEditLines, nonce: (p[poId]?.nonce ?? 0) + 1 } }))
        setFlash('Receipt reversed — edit the lines below and record the corrected receipt.')
      } else {
        setFlash('Receipt reversed.')
      }
      window.setTimeout(() => setFlash(null), 6000)
    } catch (e: unknown) {
      const code = e instanceof Error ? (() => { try { return JSON.parse(e.message)?.error } catch { return undefined } })() : undefined
      setReceiptErr(p => ({ ...p, [receiptId]: code === 'receipt_not_reversible'
        ? "This receipt can't be reversed — the goods have already been released or consumed."
        : (e instanceof Error ? e.message : 'Failed to reverse receipt.') }))
    } finally { setReceiptBusy(null) }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading POs…</div>

  return (
    <div className={embedded ? 'space-y-4' : 'min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto'}>
      {embedded
        ? <h2 className="font-semibold text-ink pt-2 border-t border-line">{config.title}</h2>
        : <h1 className="font-semibold text-ink">{config.title}</h1>}
      {!embedded && config.links && config.links.length > 0 && (
        <div className="flex flex-wrap gap-3">
          {config.links.map(l => (
            <a key={l.href} href={l.href} className={`text-sm ${l.primary ? 'font-medium ' : ''}text-accent`}>{l.label}</a>
          ))}
        </div>
      )}
      {err && <p className="text-sm text-bad">{err}</p>}
      {banner && (
        <div className="rounded-lg bg-accent-soft border border-accent px-3 py-2 text-sm text-accent">{banner}</div>
      )}
      {flash && (
        <div className="rounded-lg bg-good-soft border border-good px-3 py-2 text-sm text-good">✓ {flash}</div>
      )}

      {/* Generate drafts (raw + packing only) */}
      {config.generateDraftsEndpoint && (
        <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
          <p className="text-sm font-medium text-ink-soft">Generate draft POs from low-stock {noun}s</p>
          <p className="text-xs text-ink-faint">One PO per vendor for {noun}s below par level that have a preferred vendor.</p>
          {genErr && <p className="text-xs text-bad">{genErr}</p>}
          <button onClick={generateDrafts} disabled={generating}
            className="w-full bg-ink text-canvas rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
            {generating ? 'Generating…' : 'Generate drafts from low stock'}</button>
        </div>
      )}

      {/* Multi-item PO builder — add several items, create one draft PO per vendor */}
      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-sm font-medium text-ink-soft">Build purchase orders — add {noun}s, grouped by vendor</p>

        {/* Search / combobox to add items */}
        <div className="relative">
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={`Search ${noun}s to add…`}
            className="w-full border border-line rounded-lg px-3 py-2 text-sm" />
          {searchMatches.length > 0 && (
            <div className="absolute z-10 left-0 right-0 mt-1 bg-surface-solid border border-line rounded-lg shadow-lg max-h-60 overflow-auto">
              {searchMatches.map(it => {
                const sug = toOrder(it)
                return (
                  <button key={it.id} onClick={() => addToCart(it)}
                    className="w-full text-left px-3 py-2 text-sm hover:bg-surface-alt flex items-center justify-between gap-2">
                    <span className="truncate">{it.name}</span>
                    {config.richStock && it.status && (
                      <span className="flex items-center gap-1.5 shrink-0">
                        <span className="text-[11px] text-ink-faint tabular-nums">{it.onHand ?? 0}{it.unit ? ` ${it.unit}` : ''}</span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${STOCK_PILL[it.status] ?? ''}`}>{it.status}</span>
                        {sug != null && <span className={`text-[11px] tabular-nums ${sug > 0 ? 'text-ink-soft' : 'text-ink-faint'}`}>order {sug}</span>}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Cart rows */}
        {cart.map((r, i) => {
          const it = itemById.get(r.itemId)
          const sug = toOrder(it)
          return (
            <div key={i} className="border border-line-soft rounded-lg p-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-ink truncate">{it?.name ?? r.itemId}</span>
                <button onClick={() => removeRow(i)} className="text-ink-faint hover:text-bad shrink-0" title="Remove">✕</button>
              </div>
              {config.richStock && it?.status && (
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="text-ink-faint tabular-nums">on hand {it.onHand ?? 0}{it.unit ? ` ${it.unit}` : ''}</span>
                  <span className={`px-1.5 py-0.5 rounded-full ${STOCK_PILL[it.status] ?? ''}`}>{it.status}</span>
                  {sug != null && <span className={`tabular-nums ${sug > 0 ? 'text-ink-soft' : 'text-bad'}`}>to order {sug}{it.unit ? ` ${it.unit}` : ''}</span>}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <select value={r.vendorId} onChange={e => setRow(i, { vendorId: e.target.value })}
                  className={`flex-1 min-w-[8rem] border rounded px-2 py-1 text-sm bg-surface ${r.vendorId ? 'border-line' : 'border-warn'}`}>
                  <option value="">— vendor —</option>
                  {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
                </select>
                <input type="number" min={1} placeholder={qtyLabel} value={r.qty} onChange={e => setRow(i, { qty: e.target.value })}
                  className="w-16 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" />
                <input type="number" min={0} step="0.01" placeholder="₹/unit" value={r.cost} onChange={e => setRow(i, { cost: e.target.value })}
                  className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${Number(r.cost) > 0 ? 'border-line' : 'border-warn'}`} />
                <input type="number" min={0} max={100} step="0.5" placeholder="GST%" value={r.gst} onChange={e => setRow(i, { gst: e.target.value })}
                  className="w-16 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" />
              </div>
              {lastPrices[r.itemId] && (
                <p className="text-[10px] text-ink-faint">
                  Prefilled from last PO: ₹{lastPrices[r.itemId].cost}{lastPrices[r.itemId].gst ? ` + ${lastPrices[r.itemId].gst}% GST` : ''} — edit if it changed
                </p>
              )}
            </div>
          )
        })}

        {cart.length > 0 && (
          <p className="text-[11px] text-ink-faint">
            {(() => { const nv = new Set(cart.filter(r => r.vendorId).map(r => r.vendorId)).size
              return `${cart.length} ${noun}${cart.length === 1 ? '' : 's'} → ${nv} draft PO${nv === 1 ? '' : 's'} by vendor` })()}
          </p>
        )}
        {cartErr && <p className="text-xs text-bad">{cartErr}</p>}
        <button onClick={createPos} disabled={cartBusy || cart.length === 0}
          className="w-full bg-ink text-canvas rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {cartBusy ? 'Creating…' : 'Create Draft PO(s)'}</button>
      </div>

      {/* Date-range filter over PO history */}
      <div className="bg-surface rounded-lg p-3 shadow-sm space-y-2">
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map(p => (
            <button key={p.key} onClick={() => setPreset(p.key)}
              className={`text-xs px-2.5 py-1 rounded-full border ${preset === p.key
                ? 'bg-ink text-canvas border-ink' : 'bg-surface text-ink-soft border-line'}`}>
              {p.label}</button>
          ))}
        </div>
        {preset === 'custom' && (
          <div className="flex items-center gap-2 text-xs text-ink-soft">
            <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
              className="border border-line rounded-lg px-2 py-1 text-sm" />
            <span>to</span>
            <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
              className="border border-line rounded-lg px-2 py-1 text-sm" />
          </div>
        )}
        <p className="text-[11px] text-ink-faint">Open POs (draft, awaiting approval, approved) always show, whatever the date range.</p>
      </div>

      {pos.length === 0 && <p className="text-sm text-ink-faint">No purchase orders in this range.</p>}

      {pos.map(po => {
        const editable = po.status === 'draft' || (po.status === 'pending_approval' && isApprover)
        const rows = (editable ? (draftLines[po._id] ?? po.lines) : po.lines) ?? []
        const canReject = isApprover || (po.status === 'draft' && po.createdBy === user?.uid)
        // Past editing but not past correcting: an approver may still fix a fat-fingered ₹/unit.
        const priceFixable = !editable && isApprover
          && ['approved', 'sent', 'partially_received', 'closed'].includes(po.status)
        const priceChanges = priceFixable ? pendingPrices(po) : []
        // Approval requires a good-faith estimated cost on every line.
        const allPriced = rows.length > 0 && rows.every(l => Number(l.estUnitCost) > 0)
        const pill = STATUS_PILL[po.status]
        return (
          <div key={po._id} className="bg-surface rounded-lg p-4 shadow-sm space-y-3">
            <div className="flex justify-between items-start">
              <div>
                <p className="text-sm font-semibold text-ink">{po.poNumber}</p>
                <p className="text-xs text-ink-soft">{po.vendorId?.name ?? '—'} · {fmtDate(po.createdAt)}</p>
              </div>
              <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${pill.cls}`}>{pill.label}</span>
            </div>

            {rows.length > 0 ? (
              <div className="border border-line-soft rounded-lg overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="bg-surface-alt border-b border-line-soft">
                    <th className="text-left px-3 py-2 text-xs font-medium text-ink-soft">{noun[0].toUpperCase() + noun.slice(1)}</th>
                    <th className="text-right px-2 py-2 text-xs font-medium text-ink-soft">To Order</th>
                    <th className="text-right px-2 py-2 text-xs font-medium text-ink-soft">₹/unit</th>
                    <th className="text-right px-2 py-2 text-xs font-medium text-ink-soft">GST %</th>
                  </tr></thead>
                  <tbody>
                    {rows.map((line, idx) => (
                      <tr key={idx} className="border-t border-line-soft">
                        <td className="px-3 py-2 text-ink-soft text-xs">{nameMap.get(line.materialId) ?? line.materialId}</td>
                        <td className="px-3 py-2 text-right">
                          {editable
                            ? <input type="number" min={0} value={draftLines[po._id]?.[idx]?.qtyOrdered ?? line.qtyOrdered}
                                onChange={e => updateLineQty(po._id, idx, Number(e.target.value))}
                                className="w-20 border border-line rounded px-2 py-0.5 text-sm text-right tabular-nums" />
                            : <span className="tabular-nums text-ink">{line.qtyOrdered}</span>}
                        </td>
                        <td className="px-2 py-2 text-right">
                          {editable
                            ? <input type="number" min={0} step="0.01" placeholder="—"
                                value={draftLines[po._id]?.[idx]?.estUnitCost ?? line.estUnitCost ?? ''}
                                onChange={e => updateLineCost(po._id, idx, Number(e.target.value))}
                                className={`w-16 border rounded px-2 py-0.5 text-sm text-right tabular-nums ${Number(draftLines[po._id]?.[idx]?.estUnitCost ?? line.estUnitCost) > 0 ? 'border-line' : 'border-warn'}`} />
                            : priceFixable
                            ? <input type="number" min={0} step="0.01" placeholder="—"
                                value={priceEdits[po._id]?.[idx] ?? String(line.unitCost ?? line.estUnitCost ?? '')}
                                onChange={e => setPriceEdit(po._id, idx, e.target.value)}
                                title="Correct a wrong price — restates the payable"
                                className="w-20 border border-line-soft rounded px-2 py-0.5 text-sm text-right tabular-nums" />
                            : <span className="tabular-nums text-ink">{line.unitCost ?? line.estUnitCost ?? '—'}</span>}
                        </td>
                        <td className="px-2 py-2 text-right">
                          {editable
                            ? <input type="number" min={0} max={100} step="0.5" placeholder="0"
                                value={draftLines[po._id]?.[idx]?.gstRate ?? line.gstRate ?? ''}
                                onChange={e => updateLineGst(po._id, idx, Number(e.target.value))}
                                className="w-14 border border-line rounded px-2 py-0.5 text-sm text-right tabular-nums" />
                            : <span className="tabular-nums text-ink-soft">{line.gstRate ?? 0}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="text-xs text-ink-faint">No lines on this PO.</p>}
            {rows.length > 0 && (
              <p className="text-xs text-ink-soft text-right font-medium">
                Total (incl. GST): {rupees(rows.reduce((s, l) => s + lineValue(l), 0))}
              </p>
            )}

            {/* Approval trail */}
            <p className="text-[11px] text-ink-faint">
              {po.createdByName ? `Raised by ${po.createdByName}` : 'Raised'}
              {po.approvedByName && po.approvedAt ? ` · Approved by ${po.approvedByName} on ${fmtDate(po.approvedAt)}` : ''}
              {po.receivedByName && po.receivedAt ? ` · Received by ${po.receivedByName} on ${fmtDate(po.receivedAt)}` : ''}
              {po.status === 'closed' && po.closeReason === 'short_closed'
                ? ` · Short-closed${po.closedByName ? ` by ${po.closedByName}` : ''}${po.closedAt ? ` on ${fmtDate(po.closedAt)}` : ''}`
                : ''}
              {po.status === 'pending_approval' ? ' · Awaiting manager approval' : ''}
            </p>

            {/* Receipt history — photo + who/when, and (for open PO kinds, stock managers) Reverse/Edit
                on any receipt that hasn't already been reversed. Reversed receipts are labelled and
                carry no actions. */}
            {po.receipts && po.receipts.length > 0 && (
              <div className="space-y-1">
                <span className="text-[11px] text-ink-faint">Receipts:</span>
                {po.receipts.map((r, i) => {
                  // Pre-feature receipts carry an _id but no per-line detail — the backend refuses to
                  // reverse those (`receipt_not_reversible`), so only show the actions for receipts
                  // that are actually self-describing enough to reverse/edit.
                  const canAct = !!config.receiveMode && isStockManager && !!r._id && !!r.lines?.length
                  return (
                    <div key={r._id ?? i} className="flex flex-wrap items-center gap-2 text-[11px]">
                      <a href={r.photoUrl} target="_blank" rel="noreferrer" className="text-accent underline">📄 {i + 1}</a>
                      {(r.receivedByName || r.receivedAt) && (
                        <span className="text-ink-faint">
                          {r.receivedByName ?? 'Received'}{r.receivedAt ? ` · ${fmtDate(r.receivedAt)}` : ''}
                        </span>
                      )}
                      {r.reversedAt ? (
                        // reversedBy is a Firebase UID (no name is stored) — not worth surfacing raw.
                        <span className="text-ink-faint italic line-through">Reversed</span>
                      ) : canAct ? (
                        <>
                          <button onClick={() => reverseReceipt(po._id, r._id!)}
                            disabled={receiptBusy === `reverse:${r._id}`}
                            className="text-bad underline disabled:opacity-40">
                            {receiptBusy === `reverse:${r._id}` ? 'Reversing…' : 'Reverse'}</button>
                          <button
                            onClick={() => reverseReceipt(po._id, r._id!,
                              (r.lines ?? []).map(l => ({ index: l.index, qty: l.qty, unitCost: l.unitCost })))}
                            disabled={receiptBusy === `reverse:${r._id}`}
                            className="text-accent underline disabled:opacity-40">
                            Edit</button>
                        </>
                      ) : null}
                      {r._id && receiptErr[r._id] && <span className="w-full text-bad">{receiptErr[r._id]}</span>}
                    </div>
                  )
                })}
              </div>
            )}

            {priceChanges.length > 0 && (
              <button onClick={() => correctPrices(po)} disabled={busy === `correct prices:${po._id}`}
                className="w-full border border-warn text-ink rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                {busy === `correct prices:${po._id}`
                  ? 'Correcting…'
                  : `Correct ${priceChanges.length} price${priceChanges.length === 1 ? '' : 's'} — restates the payable`}
              </button>
            )}

            {rowErr[po._id] && <p className="text-xs text-bad">{rowErr[po._id]}</p>}

            {/* Draft / pending actions */}
            {(po.status === 'draft' || po.status === 'pending_approval') && (
              <div className="space-y-2">
                {editable && (
                  <button onClick={() => saveLines(po._id)} disabled={busy === `save:${po._id}`}
                    className="w-full border border-line text-ink-soft rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                    {busy === `save:${po._id}` ? 'Saving…' : 'Save quantities'}</button>
                )}
                {isApprover ? (
                  // Managers approve outright (from draft or a pending queue item) — needs all lines priced.
                  <>
                    <button onClick={() => approvePo(po._id)} disabled={busy === `approve:${po._id}` || !allPriced}
                      className="w-full bg-accent text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
                      {busy === `approve:${po._id}` ? 'Approving…' : 'Approve'}</button>
                    {!allPriced && <p className="text-[11px] text-warn">Enter a ₹/unit on every line to approve.</p>}
                  </>
                ) : po.status === 'draft' ? (
                  <button onClick={() => submitPo(po._id)} disabled={busy === `submit:${po._id}`}
                    className="w-full bg-accent text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
                    {busy === `submit:${po._id}` ? 'Submitting…' : 'Submit for approval'}</button>
                ) : (
                  <p className="text-xs text-accent text-center">Submitted — awaiting the plant manager.</p>
                )}
                {canReject && (
                  <button onClick={() => rejectPo(po._id)} disabled={busy === `reject:${po._id}`}
                    className="w-full border border-bad text-bad rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                    {busy === `reject:${po._id}` ? 'Rejecting…' : 'Reject'}</button>
                )}
              </div>
            )}

            {/* Approved / sent: PDF (stock managers — plant + inventory) + receive note */}
            {(po.status === 'approved' || po.status === 'sent' || po.status === 'partially_received') && (
              <div className="space-y-1">
                {isStockManager && (
                  <div className="flex gap-2">
                    <button onClick={() => download(po)} disabled={busy === `download:${po._id}`}
                      className="flex-1 border border-accent text-accent rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                      {busy === `download:${po._id}` ? 'Downloading…' : 'Download PDF'}</button>
                    <button onClick={() => copyText(po)}
                      className="flex-1 border border-line text-ink-soft rounded-lg py-2 text-sm font-medium">
                      Copy as text</button>
                  </div>
                )}
                {config.receiveMode && isStockManager && (
                  <ReceivePanel po={po} apiBase={config.apiBase} mode={config.receiveMode}
                    reload={load} nameMap={nameMap} hint={config.receiveHint} orgId={user?.orgId}
                    prefill={editPrefill[po._id]?.lines} prefillNonce={editPrefill[po._id]?.nonce}
                    onPrefillApplied={() => clearEditPrefill(po._id)}
                    onPartial={n => closeWithConfirm(po, n, true)}
                    onDone={m => { setFlash(m); window.setTimeout(() => setFlash(null), 6000) }} />
                )}
                {/* Standing short-close: stop expecting the balance and close the PO out. */}
                {isStockManager && (
                  <button onClick={() => closeWithConfirm(po, outstandingOf(po), false)}
                    disabled={busy === `close:${po._id}`}
                    className="w-full border border-line text-ink-soft rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                    {busy === `close:${po._id}` ? 'Closing…' : 'Close PO'}</button>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
