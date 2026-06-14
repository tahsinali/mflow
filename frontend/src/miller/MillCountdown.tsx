import { useEffect, useState } from 'react'

interface Props {
  dueAt: number
  onExpired: () => void
}

function formatTime(ms: number): string {
  if (ms <= 0) return '00:00'
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export default function MillCountdown({ dueAt, onExpired }: Props) {
  const [remaining, setRemaining] = useState(() => dueAt - Date.now())

  useEffect(() => {
    const interval = setInterval(() => {
      const r = dueAt - Date.now()
      setRemaining(r)
      if (r <= 0) {
        clearInterval(interval)
        onExpired()
      }
    }, 1000)
    return () => clearInterval(interval)
  }, [dueAt, onExpired])

  const urgent = remaining < 5 * 60 * 1000  // last 5 minutes
  const color = remaining <= 0
    ? 'text-red-600'
    : urgent
      ? 'text-orange-500'
      : 'text-green-600'

  return (
    <div className="text-center py-3">
      <p className="text-xs text-gray-400 mb-1">Mill check in</p>
      <p className={`text-4xl font-mono font-bold ${color}`}>
        {formatTime(remaining)}
      </p>
      {urgent && remaining > 0 && (
        <p className="text-xs text-orange-500 mt-1">Check coming up soon</p>
      )}
      {remaining <= 0 && (
        <p className="text-xs text-red-600 mt-1">Mill check required!</p>
      )}
    </div>
  )
}
