import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, ChevronDown, ChevronUp, Check, X } from 'lucide-react'
import { useNotifications } from './useNotifications'

// "You have upkeep tasks" — collapsed strip above the page, same shell placement as PunchNudge.
// Renders nothing when there's nothing unseen; expands to the same acknowledge/dismiss actions as
// the bell menu, just surfaced without having to open it.
export default function UpkeepBanner() {
  const { unseen, acknowledge, dismiss } = useNotifications()
  const [expanded, setExpanded] = useState(false)

  if (unseen.length === 0) return null

  return (
    <div className="border-b border-amber-200 bg-amber-50">
      <button onClick={() => setExpanded(e => !e)} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
        <span className="text-sm font-medium text-amber-900">
          You have {unseen.length} upkeep task{unseen.length === 1 ? '' : 's'} that need attention.
        </span>
        {expanded ? <ChevronUp className="ml-auto h-4 w-4 text-amber-600" /> : <ChevronDown className="ml-auto h-4 w-4 text-amber-600" />}
      </button>
      {expanded && (
        <div className="px-3 pb-2 space-y-1.5">
          {unseen.map(n => (
            <div key={n._id} className="flex items-center gap-2 rounded bg-white/60 px-2 py-1.5 text-sm">
              <Link to={n.url || '#'} className="flex-1 text-gray-800 hover:underline">{n.message}</Link>
              <button onClick={() => acknowledge(n._id)} aria-label="Acknowledge" className="text-emerald-700">
                <Check className="h-3.5 w-3.5" />
              </button>
              <button onClick={() => dismiss(n._id)} aria-label="Dismiss" className="text-gray-400">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
