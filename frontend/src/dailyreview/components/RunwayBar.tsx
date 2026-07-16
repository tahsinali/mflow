import { useState } from 'react'
import type { CoverageStatus } from '../api'

// Fill bar: how much of a material's firm (open-PO) demand its on-hand stock can cover. Full green =
// covered; a partial red bar = you're short by the empty remainder. Pure quantity, no time axis.
// A blue striped segment after the solid fill shows supply already ON ORDER (placed material POs not
// yet received) filling the gap toward committed — so "short, but a PO is on the way" reads at a glance.
export function CoverageBar({ status, onHand, committed, onOrder = 0, title }: {
  status: CoverageStatus; onHand: number; committed: number; onOrder?: number; title?: string
}) {
  // Covered fraction of committed demand. No demand → nothing to cover → full bar.
  const fillPct = committed > 0 ? Math.max(4, Math.min(100, (onHand / committed) * 100)) : 100
  const bg = status === 'short' ? 'var(--dr-red)' : status === 'below_floor' ? 'var(--dr-amber)' : 'var(--dr-green)'
  // Incoming (already-ordered) supply, capped to the remaining gap so the bar never exceeds committed.
  const gapPct = Math.max(0, 100 - fillPct)
  const incomingPct = committed > 0 ? Math.min(gapPct, (onOrder / committed) * 100) : 0
  const stripes = 'repeating-linear-gradient(45deg, #3b82f6 0, #3b82f6 4px, rgba(59,130,246,0.25) 4px, rgba(59,130,246,0.25) 8px)'
  const [hover, setHover] = useState(false)
  return (
    <div
      className="relative h-5 rounded-md"
      style={{ background: 'var(--dr-track)', cursor: title ? 'help' : undefined }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* overflow-hidden only on the fill layer, so it clips the segment corners but NOT the tooltip
          (which is a sibling below — an overflow-hidden parent would clip the hover popup). */}
      <div className="absolute inset-0 flex overflow-hidden rounded-md">
        <div className="h-full" style={{ width: `${fillPct}%`, background: bg }} />
        {incomingPct > 0 && <div className="h-full" style={{ width: `${incomingPct}%`, background: stripes }} />}
      </div>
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
