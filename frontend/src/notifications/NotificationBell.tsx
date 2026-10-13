import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Bell, Check, X, CheckCheck, AlertTriangle } from 'lucide-react'
import { useNotifications } from './useNotifications'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'

// Bell menu in the top bar. Two sources:
//   - upkeep notifications that are mine (unseen + acknowledged), each with acknowledge/dismiss
//   - standing conditions that need a decision, which have no per-item lifecycle: they are true until
//     someone settles them where they live. Price disagreements are the first of those.
//
// A standing condition counts as ONE badge however many rows sit behind it — the badge answers "is
// there something to deal with", and four prices needing one trip to one screen is one errand.
const MGRS = ['plant_manager', 'ops_manager']

export default function NotificationBell() {
  const { items, unseen, acknowledge, dismiss } = useNotifications()
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  const [priceCount, setPriceCount] = useState(0)
  const canSeePrices = !!user && MGRS.some(r => user.roles.includes(r as never))

  useEffect(() => {
    if (!canSeePrices) return
    let alive = true
    // Never let this break the bell: a failure just means no price entry.
    const read = async () => {
      try { const r = await apiGet<{ rows: unknown[] }>('/price-discrepancies'); if (alive) setPriceCount(r.rows.length) }
      catch { if (alive) setPriceCount(0) }
    }
    read()
    const t = setInterval(read, 5 * 60_000)   // a nag, not a live feed
    return () => { alive = false; clearInterval(t) }
  }, [canSeePrices])

  const badge = unseen.length + (priceCount > 0 ? 1 : 0)

  return (
    <div className="relative">
      <button onClick={() => setOpen(o => !o)} aria-label="Notifications" className="relative rounded p-1.5 text-ink-soft hover:bg-surface-alt">
        <Bell className="h-5 w-5" />
        {badge > 0 && (
          <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-bad px-1 text-[10px] font-semibold text-white">
            {badge > 9 ? '9+' : badge}
          </span>
        )}
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-40 mt-2 w-80 max-h-96 overflow-y-auto rounded-lg border border-line bg-surface-solid shadow-lg">
            <div className="px-3 py-2 border-b border-line-soft text-sm font-semibold text-ink-soft">Notifications</div>
            {priceCount > 0 && (
              <Link to="/finished-goods/config" onClick={() => setOpen(false)}
                className="flex items-start gap-2 px-3 py-2.5 border-b border-line-soft bg-warn-soft hover:brightness-95">
                <AlertTriangle className="h-4 w-4 shrink-0 text-warn mt-0.5" />
                <span className="text-sm text-ink">
                  {priceCount === 1
                    ? '1 SKU is priced differently on a live PO than we hold'
                    : `${priceCount} SKUs are priced differently on live POs than we hold`}
                  <span className="block text-xs text-ink-soft mt-0.5">Settle it on the SKU Catalogue →</span>
                </span>
              </Link>
            )}
            {items.length === 0 && priceCount === 0 && <div className="px-3 py-6 text-center text-sm text-ink-faint">Nothing here.</div>}
            {items.map(n => (
              <div key={n._id} className={`px-3 py-2.5 border-b border-line-soft text-sm ${n.status === 'unseen' ? 'bg-warn-soft' : ''}`}>
                <Link to={n.url || '#'} onClick={() => setOpen(false)} className="block text-ink hover:underline">{n.message}</Link>
                <div className="mt-1.5 flex items-center gap-2">
                  {n.status === 'unseen' ? (
                    <button onClick={() => acknowledge(n._id)} className="flex items-center gap-1 text-xs text-good hover:underline">
                      <Check className="h-3 w-3" /> Acknowledge
                    </button>
                  ) : (
                    // Not a second action — a visible record that Acknowledge was already used, so
                    // the button set going from two to one doesn't read as broken.
                    <span className="flex items-center gap-1 text-xs text-ink-faint">
                      <CheckCheck className="h-3 w-3" /> Seen
                    </span>
                  )}
                  <button onClick={() => dismiss(n._id)} className="flex items-center gap-1 text-xs text-ink-faint hover:underline">
                    <X className="h-3 w-3" /> Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
