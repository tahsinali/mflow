import { useState } from 'react'
import { addDays, fmtDayMonth } from './dates'
import { btn, btnPrimary, popover } from './ui'

interface Props { start: string; dates: string[]; onCopy: (withCounts: boolean, replace: boolean) => void; primary?: boolean }

// "Copy last week": the 7 days before the window → the window, same weekday to same weekday, on the
// server (Decision 7). Counts default ON: the point is to start from last week's plan and only edit it.
// Actuals are never copied.
export default function CopyWeek({ start, dates, onCopy, primary = false }: Props) {
  const [open, setOpen] = useState(false)
  const [counts, setCounts] = useState(true)
  const [replace, setReplace] = useState(false)
  const box = 'flex items-center gap-1.5 text-xs font-bold text-ink-soft'
  return (
    <span className="relative">
      <button type="button" className={primary ? btnPrimary : btn} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {primary ? 'Copy last week’s plan…' : '⧉ Copy last week…'}
      </button>
      {open && (
        <span role="dialog" aria-label="Copy last week" className={`${popover} absolute right-0 top-[calc(100%+6px)] z-50 flex w-[300px] flex-col gap-2.5 p-3.5`}>
          <span className="text-xs leading-relaxed text-ink-soft">
            Copy the plan of <b className="text-ink">{fmtDayMonth(addDays(start, -7))} – {fmtDayMonth(addDays(start, -1))}</b> into{' '}
            <b className="text-ink">{fmtDayMonth(dates[0])} – {fmtDayMonth(dates[6])}</b>, same weekday to same weekday. Days before today are skipped.
          </span>
          <label className={box}><input type="checkbox" className="accent-accent" checked={counts} onChange={e => setCounts(e.target.checked)} /> Copy counts too (otherwise people only)</label>
          <label className={box}><input type="checkbox" className="accent-accent" checked={replace} onChange={e => setReplace(e.target.checked)} /> Overwrite cells already planned</label>
          <span className="text-[11px] text-ink-faint">Actual counts are never copied.</span>
          <span className="flex justify-end gap-2">
            <button type="button" className={btn} onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className={btnPrimary} onClick={() => { onCopy(counts, replace); setOpen(false) }}>Copy</button>
          </span>
        </span>
      )}
    </span>
  )
}
