// frontend/src/stock/ReconcilePanel.tsx
import { useState } from 'react'
import {
  reconcilePreview, reconcileCommit,
  type ReconcileCategory, type ReconcileItem, type ReconcilePlan,
} from './reconcile'

const n1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString()

// Bidirectional physical-count truth-up across inventory types. Preview the plan, then a separate explicit
// Commit applies it. Nothing writes until Commit. Shrinkage shows a per-lot FEFO write-down (flour/raw) or a
// single correction (finished_goods/packing); overage shows a single positive correction.
export function ReconcilePanel(
  { category, title, items, onDone }:
  { category: ReconcileCategory; title: string; items: ReconcileItem[]; onDone: () => void },
) {
  const [itemId, setItemId] = useState('')
  const [physical, setPhysical] = useState('')
  const [plan, setPlan] = useState<ReconcilePlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const unit = items.find(i => i.itemId === itemId)?.unit ?? ''

  const preview = async () => {
    setErr(null); setOk(null); setPlan(null)
    if (!itemId || physical.trim() === '') { setErr('Pick an item and a physical count (≥ 0).'); return }
    const q = Number(physical)
    if (!Number.isFinite(q) || q < 0) { setErr('Pick an item and a physical count (≥ 0).'); return }
    try { setPlan(await reconcilePreview(category, itemId, q)) }
    catch { setErr("Couldn't preview — check your permissions.") }
  }
  const commit = async () => {
    if (!plan || busy) return
    setErr(null); setBusy(true)
    try {
      await reconcileCommit(category, plan.itemId, plan.physicalQty)
      const verb = plan.gap > 0 ? 'Wrote down' : plan.gap < 0 ? 'Added' : 'Reconciled'
      setOk(`${verb} ${n1(Math.abs(plan.gap))} ${plan.unit} of ${plan.label}. On-hand is now ${n1(plan.resultingOnHand)} ${plan.unit}.`)
      setPlan(null); setPhysical(''); onDone()
    }
    catch { setErr("Couldn't commit — check your permissions.") }
    finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">{title}</p>
      <p className="text-xs text-gray-500">Count the physical stock, enter it, and truth the book to it. Shrinkage writes down oldest lots first; a higher count books the extra as found stock.</p>
      <div className="flex gap-2">
        <select value={itemId} onChange={e => { setItemId(e.target.value); setPlan(null) }} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select item…</option>
          {items.map(i => <option key={i.itemId} value={i.itemId}>{i.label} (on hand {n1(i.bookOnHand)} {i.unit})</option>)}
        </select>
        <input type="number" value={physical} onChange={e => { setPhysical(e.target.value); setPlan(null) }} placeholder={`physical ${unit || 'qty'}`} className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={preview} className="bg-gray-200 rounded-lg px-3 py-2 text-sm font-semibold">Preview</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {ok && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {ok}</p>}
      {plan && (
        <div className="border border-gray-200 rounded-lg p-3 text-sm space-y-1">
          <div className="flex justify-between"><span>Book on-hand</span><span className="tabular-nums">{n1(plan.bookOnHand)} {plan.unit}</span></div>
          <div className="flex justify-between"><span>Physical count</span><span className="tabular-nums">{n1(plan.physicalQty)} {plan.unit}</span></div>
          {plan.gap > 0 && plan.writeOffs.length > 0 && (
            <>
              <p className="text-xs text-gray-500 pt-1">Writing off {n1(plan.gap)} {plan.unit} from {plan.writeOffs.length} lot(s), oldest first:</p>
              {plan.writeOffs.map(w => (
                <div key={w.lotId} className="flex justify-between text-xs text-gray-600">
                  <span>Lot {w.label}{w.expired ? ' (expired)' : ''}</span>
                  <span className="tabular-nums">−{n1(w.qty)} {plan.unit}</span>
                </div>
              ))}
              {plan.residual > 0 && <p className="text-xs text-amber-600">{n1(plan.residual)} {plan.unit} couldn't be tied to a lot (adjust manually).</p>}
            </>
          )}
          {plan.gap > 0 && plan.writeOffs.length === 0 && (
            <p className="text-xs text-gray-500 pt-1">Writing down {n1(plan.gap)} {plan.unit}.</p>
          )}
          {plan.gap < 0 && (
            <p className="text-xs text-gray-500 pt-1">Physical is {n1(-plan.gap)} {plan.unit} above book — booking the extra as found stock.</p>
          )}
          {plan.gap === 0 && <p className="text-xs text-gray-500 pt-1">Book matches physical. Nothing to change.</p>}
          <div className="flex justify-between font-semibold pt-1"><span>Resulting on-hand</span><span className="tabular-nums">{n1(plan.resultingOnHand)} {plan.unit}</span></div>
          {plan.gap !== 0 && (
            <button onClick={commit} disabled={busy} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold mt-1 disabled:opacity-50">{busy ? 'Committing…' : (plan.gap > 0 ? 'Commit write-down' : 'Commit found stock')}</button>
          )}
        </div>
      )}
    </div>
  )
}
