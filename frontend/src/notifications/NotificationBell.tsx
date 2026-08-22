import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Bell, Check, X, CheckCheck } from 'lucide-react'
import { useNotifications } from './useNotifications'

// Bell menu in the top bar: every upkeep notification that's mine (unseen + acknowledged), newest
// first, each with acknowledge/dismiss. Same underlying data as UpkeepBanner and the nav badge —
// this is just the "browse everything" rendering of it.
export default function NotificationBell() {
  const { items, unseen, acknowledge, dismiss } = useNotifications()
  const [open, setOpen] = useState(false)

  return (
    <div className="relative">
      <button onClick={() => setOpen(o => !o)} aria-label="Notifications" className="relative rounded p-1.5 text-gray-600 hover:bg-gray-100">
        <Bell className="h-5 w-5" />
        {unseen.length > 0 && (
          <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold text-white">
            {unseen.length > 9 ? '9+' : unseen.length}
          </span>
        )}
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-40 mt-2 w-80 max-h-96 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg">
            <div className="px-3 py-2 border-b border-gray-100 text-sm font-semibold text-gray-700">Upkeep notifications</div>
            {items.length === 0 && <div className="px-3 py-6 text-center text-sm text-gray-400">Nothing here.</div>}
            {items.map(n => (
              <div key={n._id} className={`px-3 py-2.5 border-b border-gray-50 text-sm ${n.status === 'unseen' ? 'bg-amber-50' : ''}`}>
                <Link to={n.url || '#'} onClick={() => setOpen(false)} className="block text-gray-800 hover:underline">{n.message}</Link>
                <div className="mt-1.5 flex items-center gap-2">
                  {n.status === 'unseen' ? (
                    <button onClick={() => acknowledge(n._id)} className="flex items-center gap-1 text-xs text-emerald-700 hover:underline">
                      <Check className="h-3 w-3" /> Acknowledge
                    </button>
                  ) : (
                    // Not a second action — a visible record that Acknowledge was already used, so
                    // the button set going from two to one doesn't read as broken.
                    <span className="flex items-center gap-1 text-xs text-gray-400">
                      <CheckCheck className="h-3 w-3" /> Seen
                    </span>
                  )}
                  <button onClick={() => dismiss(n._id)} className="flex items-center gap-1 text-xs text-gray-400 hover:underline">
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
