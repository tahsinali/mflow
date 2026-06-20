import { useAllMillTimers } from './useAllMillTimers'
import { useFloorMillTimer } from './useFloorMillTimer'
import { useAuth } from '../auth/AuthContext'

// One floor-wide "next mill check" countdown (replaces the old per-mill countdowns).
function FloorCountdown({ orgId, hasRunning }: { orgId: string; hasRunning: boolean }) {
  const { secondsLeft } = useFloorMillTimer(orgId, hasRunning)
  if (secondsLeft === null) return null
  const mins = Math.floor(secondsLeft / 60)
  const secs = secondsLeft % 60
  const label = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  const color = secondsLeft <= 0
    ? 'bg-red-100 text-red-700 border-red-300'
    : secondsLeft < 5 * 60
      ? 'bg-orange-100 text-orange-700 border-orange-300'
      : 'bg-green-100 text-green-700 border-green-300'
  return (
    <span className={`text-xs font-mono font-bold rounded-lg px-2 py-1 border self-center shrink-0 ${color}`}>
      check {label}
    </span>
  )
}

const MILL_ROLES = ['miller', 'supervisor', 'plant_manager', 'ops_manager']

export default function MillStatusBar() {
  const { user } = useAuth()
  const showsMills = !!user && user.roles.some(role => MILL_ROLES.includes(role))
  // Only subscribe to RTDB for roles that see the bar (empty orgId = no subscription).
  const orgId = showsMills ? (user?.orgId ?? '') : ''
  const timers = useAllMillTimers(orgId)

  if (!showsMills || timers.length === 0) return null

  // Active per-mill timer nodes are the running-mill source; the per-mill dueAt is no
  // longer a check deadline (the floor timer owns the check cadence), so we no longer
  // render a per-mill countdown — just the machine + the single floor countdown.
  const mills = Array.from(new Set(timers.map(t => t.millNumber))).sort((a, b) => a - b)

  return (
    <div className="bg-gray-800 px-4 py-2 flex gap-3 overflow-x-auto">
      <span className="text-xs text-gray-400 shrink-0 self-center">Mills:</span>
      {mills.map(n => (
        <div key={n} className="flex items-center gap-1.5 bg-gray-700 rounded-lg px-3 py-1.5 shrink-0">
          <span className="text-xs text-white font-medium">Mill {n}</span>
        </div>
      ))}
      {user?.roles.includes('miller') && <FloorCountdown orgId={orgId} hasRunning={timers.length > 0} />}
    </div>
  )
}
