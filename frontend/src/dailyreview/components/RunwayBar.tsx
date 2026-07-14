import { useState } from 'react'

export function RunwayBar({ color, daysToBreach, leadTimeDays, title }: { color: 'red' | 'amber' | 'green'; daysToBreach: number | null; leadTimeDays: number; title?: string }) {
  const HORIZON = 14
  const fillPct = daysToBreach == null ? 100 : Math.max(6, Math.min(100, (daysToBreach / HORIZON) * 100))
  const leadPct = Math.min(100, (leadTimeDays / HORIZON) * 100)
  const bg = color === 'red' ? 'var(--dr-red)' : color === 'amber' ? 'var(--dr-amber)' : 'var(--dr-green)'
  const [hover, setHover] = useState(false)
  return (
    <div
      className="relative h-5 rounded-md"
      style={{ background: 'var(--dr-track)', cursor: title ? 'help' : undefined }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div className="h-full rounded-md" style={{ width: `${fillPct}%`, background: bg }} />
      {daysToBreach != null && (
        <div className="absolute -top-1 -bottom-1 w-[2px]" style={{ left: `${leadPct}%`, background: 'var(--dr-marker)' }} />
      )}
      {title && hover && (
        <div
          style={{
            position:     'absolute',
            bottom:       'calc(100% + 6px)',
            left:         '50%',
            transform:    'translateX(-50%)',
            background:   'var(--dr-ink)',
            color:        'var(--dr-card)',
            fontSize:     '12px',
            fontWeight:   600,
            whiteSpace:   'nowrap',
            padding:      '4px 8px',
            borderRadius: '6px',
            pointerEvents: 'none',
            zIndex:       10,
            boxShadow:    '0 2px 8px rgba(0,0,0,0.25)',
          }}
        >
          {title}
        </div>
      )}
    </div>
  )
}
