import { useEffect, useRef } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'

// Horizontally scrollable chip selector with a detail panel below — the browsing pattern from the
// Daily Review sales-order carousel, so the two pages read the same way. The active chip is scrolled
// into view rather than left off-screen, which is what makes arrow-stepping usable on a phone.
//
// NOTE: Daily Review still has its own copy. That one is inline-styled against Daily Review's private
// CSS variables (--dr-card, --dr-line); converting it to this Tailwind version would mean restyling a
// live page for no user-visible gain, so it is deliberately left alone until that page is touched for
// another reason.

export interface Chip { key: string; label: string; meta?: string; tone?: 'default' | 'warn' | 'bad' }

export default function ChipCarousel(
  { chips, activeKey, onSelect, children }: {
    chips: Chip[]
    activeKey: string
    onSelect: (key: string) => void
    children: React.ReactNode
  },
) {
  const stripRef = useRef<HTMLDivElement | null>(null)
  const idx = Math.max(0, chips.findIndex(c => c.key === activeKey))

  useEffect(() => {
    stripRef.current
      ?.querySelector<HTMLElement>(`[data-chip="${CSS.escape(activeKey)}"]`)
      ?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' })
  }, [activeKey])

  const step = (delta: number) => {
    const next = chips[idx + delta]
    if (next) onSelect(next.key)
  }

  return (
    <div className="bg-white rounded-lg p-3 shadow-sm">
      <div ref={stripRef} className="flex items-center gap-1.5 overflow-x-auto pb-2">
        <button onClick={() => step(-1)} disabled={idx <= 0} aria-label="Previous"
          className="shrink-0 border border-gray-200 rounded-lg px-2 py-2 text-gray-500 disabled:opacity-30">
          <ChevronLeft size={14} />
        </button>

        {chips.map(c => {
          const active = c.key === activeKey
          const tone = c.tone === 'bad' ? 'text-red-600' : c.tone === 'warn' ? 'text-amber-700' : 'text-gray-500'
          return (
            <button key={c.key} data-chip={c.key} onClick={() => onSelect(c.key)}
              aria-current={active}
              className={`shrink-0 text-left border rounded-lg px-3 py-1.5 ${
                active ? 'bg-gray-900 border-gray-900 text-white' : 'bg-white border-gray-200 text-gray-800'}`}>
              <span className="block text-xs font-semibold">{c.label}</span>
              {c.meta && (
                <span className={`block text-[10px] ${active ? 'text-gray-300' : tone}`}>{c.meta}</span>
              )}
            </button>
          )
        })}

        <button onClick={() => step(1)} disabled={idx >= chips.length - 1} aria-label="Next"
          className="shrink-0 border border-gray-200 rounded-lg px-2 py-2 text-gray-500 disabled:opacity-30">
          <ChevronRight size={14} />
        </button>
      </div>
      {children}
    </div>
  )
}
