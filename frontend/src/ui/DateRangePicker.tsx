import { useEffect, useRef, useState } from 'react'

// One dropdown that picks a start AND an end date on a single calendar. Replaces the pair of native
// <input type="date"> boxes, which made the operator open two separate pickers and gave them no view
// of the span they were choosing — the thing they actually care about.
//
// Values are plain `YYYY-MM-DD` strings in LOCAL time, never Date objects: the callers window on
// calendar days, and round-tripping through a Date is how a range silently shifts by a day for
// anyone east of UTC.

const ISO = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const parseISO = (s: string): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
}
const fmtShort = (s: string) => {
  const d = parseISO(s)
  return d ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : ''
}
const DOW = ['M', 'T', 'W', 'T', 'F', 'S', 'S']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export interface DateRangePickerProps {
  from: string            // '' = unset
  to: string              // '' = unset
  onChange: (from: string, to: string) => void
  /** Latest selectable day, inclusive. Omit for no ceiling. */
  max?: string
  label?: string
  className?: string
}

export default function DateRangePicker({ from, to, onChange, max, label = 'Pick dates', className = '' }: DateRangePickerProps) {
  const [open, setOpen] = useState(false)
  // The month on screen. Opens on the range's start when there is one, otherwise today.
  const [cursor, setCursor] = useState(() => parseISO(from) ?? new Date())
  // Half-finished selection: the first click lands here, the second completes the range. Kept
  // separate from `from`/`to` so the caller never sees a range with only one end.
  const [anchor, setAnchor] = useState<string>('')
  const [hover, setHover] = useState<string>('')
  const boxRef = useRef<HTMLDivElement>(null)

  // Close on an outside click or Escape — a popover that can only be dismissed by re-clicking its
  // own button is a trap when it covers the table underneath.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) { setOpen(false); setAnchor('') } }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); setAnchor('') } }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])

  useEffect(() => { if (open) setCursor(parseISO(from) ?? new Date()) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // Monday-first grid, padded to whole weeks.
  const year = cursor.getFullYear(), month = cursor.getMonth()
  const first = new Date(year, month, 1)
  const lead = (first.getDay() + 6) % 7                       // Sun=0 -> 6, Mon=1 -> 0
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const cells: (Date | null)[] = [
    ...Array(lead).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => new Date(year, month, i + 1)),
  ]
  while (cells.length % 7) cells.push(null)

  const todayIso = ISO(new Date())
  // While a range is half-made, preview against whatever the pointer is over — the operator can see
  // the span before committing to it.
  const previewEnd = anchor && hover ? hover : ''
  const lo = anchor ? (previewEnd && previewEnd < anchor ? previewEnd : anchor) : from
  const hi = anchor ? (previewEnd && previewEnd > anchor ? previewEnd : (previewEnd ? anchor : anchor)) : to

  const pick = (iso: string) => {
    if (!anchor) { setAnchor(iso); setHover(iso); return }
    // Second click completes it. Clicking before the anchor is a perfectly ordinary way to select
    // backwards, so order the pair rather than rejecting it.
    const [a, b] = iso < anchor ? [iso, anchor] : [anchor, iso]
    onChange(a, b)
    setAnchor(''); setHover(''); setOpen(false)
  }

  const summary = from && to
    ? (from === to ? fmtShort(from) : `${fmtShort(from)} – ${fmtShort(to)}`)
    : label

  const cellClass = (iso: string, disabled: boolean) => {
    const inSpan = lo && hi && iso >= lo && iso <= hi
    const isEnd = iso === lo || iso === hi
    if (disabled) return 'text-line cursor-not-allowed'
    if (isEnd && (from || anchor)) return 'bg-ink text-canvas font-semibold rounded-lg'
    if (inSpan) return 'bg-accent-soft text-accent-ink'
    return `hover:bg-line-soft rounded-lg ${iso === todayIso ? 'font-bold text-accent' : ''}`
  }

  return (
    <div ref={boxRef} className={`relative inline-block ${className}`}>
      <button type="button" onClick={() => setOpen(o => !o)}
        className="text-xs border border-line rounded-lg px-2 py-1 bg-surface backdrop-blur-lg hover:border-ink-faint flex items-center gap-1.5">
        <span>{summary}</span>
        <span className="text-ink-faint">▾</span>
      </button>

      {open && (
        <div className="absolute z-40 mt-1 w-[17rem] rounded-2xl border border-line bg-surface-solid shadow-lg p-3">
          <div className="flex items-center justify-between mb-2">
            <button type="button" onClick={() => setCursor(new Date(year, month - 1, 1))}
              className="px-2 py-0.5 text-ink-faint hover:text-ink rounded" aria-label="Previous month">‹</button>
            <span className="text-xs font-semibold">{MONTHS[month]} {year}</span>
            <button type="button" onClick={() => setCursor(new Date(year, month + 1, 1))}
              className="px-2 py-0.5 text-ink-faint hover:text-ink rounded" aria-label="Next month">›</button>
          </div>

          <div className="grid grid-cols-7 gap-0.5 mb-1">
            {DOW.map((d, i) => <span key={i} className="text-center text-[10px] uppercase text-ink-faint">{d}</span>)}
          </div>
          <div className="grid grid-cols-7 gap-0.5" onMouseLeave={() => setHover('')}>
            {cells.map((d, i) => {
              if (!d) return <span key={i} />
              const iso = ISO(d)
              const disabled = !!max && iso > max
              return (
                <button key={i} type="button" disabled={disabled}
                  onMouseEnter={() => anchor && setHover(iso)}
                  onClick={() => pick(iso)}
                  className={`h-7 text-xs tabular-nums ${cellClass(iso, disabled)}`}>
                  {d.getDate()}
                </button>
              )
            })}
          </div>

          <div className="flex items-center justify-between mt-2 pt-2 border-t border-line-soft text-[11px]">
            <span className="text-ink-faint">
              {anchor ? 'Now pick the end date' : from && to ? `${fmtShort(from)} – ${fmtShort(to)}` : 'Pick a start date'}
            </span>
            <button type="button" onClick={() => { onChange('', ''); setAnchor(''); setHover('') }}
              className="text-ink-faint underline hover:text-ink">Clear</button>
          </div>
        </div>
      )}
    </div>
  )
}
