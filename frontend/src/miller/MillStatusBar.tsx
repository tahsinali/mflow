import { useEffect, useState } from 'react'
import { useAllMillTimers } from './useAllMillTimers'
import { useAuth } from '../auth/AuthContext'

function LiveRemaining({ dueAt }: { dueAt: number }) {
  const [remaining, setRemaining] = useState(() => dueAt - Date.now())

  useEffect(() => {
    const interval = setInterval(() => setRemaining(dueAt - Date.now()), 1000)
    return () => clearInterval(interval)
  }, [dueAt])

  const mins = Math.max(0, Math.floor(remaining / 60000))
  const secs = Math.max(0, Math.floor((remaining % 60000) / 1000))
  const label = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  const color = remaining <= 0
    ? 'bg-red-100 text-red-700 border-red-300'
    : remaining < 5 * 60 * 1000
      ? 'bg-orange-100 text-orange-700 border-orange-300'
      : 'bg-green-100 text-green-700 border-green-300'

  return (
    <span className={`text-xs font-mono font-bold ${color}`}>{label}</span>
  )
}

const MILL_ROLES = ['miller', 'supervisor', 'plant_manager', 'ops_manager']

export default function MillStatusBar() {
  const { user } = useAuth()
  const showsMills = !!user && MILL_ROLES.includes(user.role)
  // Only subscribe to RTDB for roles that see the bar (empty orgId = no subscription).
  const timers = useAllMillTimers(showsMills ? (user?.orgId ?? '') : '')

  if (!showsMills || timers.length === 0) return null

  return (
    <div className="bg-gray-800 px-4 py-2 flex gap-3 overflow-x-auto">
      <span className="text-xs text-gray-400 shrink-0 self-center">Mills:</span>
      {timers.map(t => (
        <div
          key={t.millRunId}
          className="flex items-center gap-1.5 bg-gray-700 rounded-lg px-3 py-1.5 shrink-0"
        >
          <span className="text-xs text-white font-medium">Mill {t.millNumber}</span>
          <span className="text-gray-500">·</span>
          <LiveRemaining dueAt={t.dueAt} />
        </div>
      ))}
    </div>
  )
}
