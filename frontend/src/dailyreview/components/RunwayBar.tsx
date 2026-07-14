import { useState } from 'react'
import type { CoverageStatus } from '../api'

// Fill bar: how much of a material's firm (open-PO) demand its on-hand stock can cover. Full green =
// covered; a partial red bar = you're short by the empty remainder. Pure quantity, no time axis.
export function CoverageBar({ status, onHand, committed, title }: {
  status: CoverageStatus; onHand: number; committed: number; title?: string
}) {
  // Covered fraction of committed demand. No demand → nothing to cover → full bar.
  const fillPct = committed > 0 ? Math.max(4, Math.min(100, (onHand / committed) * 100)) : 100
  const bg = status === 'short' ? 'var(--dr-red)' : status === 'below_floor' ? 'var(--dr-amber)' : 'var(--dr-green)'
  const [hover, setHover] = useState(false)
  return (
    <div
      className="relative h-5 rounded-md"
      style={{ background: 'var(--dr-track)', cursor: title ? 'help' : undefined }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div className="h-full rounded-md" style={{ width: `${fillPct}%`, background: bg }} />
      {title && hover && (
        <div
          style={{
            position: 'absolute', bottom: 'calc(100% + 6px)', left: '50%', transform: 'translateX(-50%)',
            background: 'var(--dr-ink)', color: 'var(--dr-card)', fontSize: '12px', fontWeight: 600,
            whiteSpace: 'nowrap', padding: '4px 8px', borderRadius: '6px', pointerEvents: 'none', zIndex: 10,
            boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
          }}
        >
          {title}
        </div>
      )}
    </div>
  )
}
