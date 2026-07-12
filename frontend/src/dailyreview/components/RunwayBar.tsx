export function RunwayBar({ color, daysToBreach, leadTimeDays }: { color: 'red' | 'amber' | 'green'; daysToBreach: number | null; leadTimeDays: number }) {
  const HORIZON = 14
  const fillPct = daysToBreach == null ? 100 : Math.max(6, Math.min(100, (daysToBreach / HORIZON) * 100))
  const leadPct = Math.min(100, (leadTimeDays / HORIZON) * 100)
  const bg = color === 'red' ? 'var(--dr-red)' : color === 'amber' ? 'var(--dr-amber)' : 'var(--dr-green)'
  return (
    <div className="relative h-5 rounded-md" style={{ background: 'var(--dr-track)' }}>
      <div className="h-full rounded-md" style={{ width: `${fillPct}%`, background: bg }} />
      {daysToBreach != null && (
        <div className="absolute -top-1 -bottom-1 w-[2px]" style={{ left: `${leadPct}%`, background: 'var(--dr-marker)' }} />
      )}
    </div>
  )
}
