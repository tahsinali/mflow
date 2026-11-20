import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { closeSpellings, exactName, newGuestId, suggest, type NameOption } from './crew'
import { btn, btnPrimary, popover } from './ui'

// One section's crew on one day (Who row, Tahsin 2026-11-06). Type to pick from the roster; several names allowed.
// A name not on the roster is never added by a suggestion or by Enter: Enter opens a pop-up with the cursor on Cancel,
// offering close spellings, and only its own button adds the new name.
export default function WhoCell({ value, options, nameOf, locked, label, onChange, onAllWeek }: {
  value: string[]; options: NameOption[]; nameOf: (id: string) => string; locked: boolean; label: string
  onChange: (next: string[]) => void; onAllWeek?: () => void
}) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const [ask, setAsk] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = open ? suggest(text, options, value) : []
  useEffect(() => { setHi(0) }, [text])

  const add = (id: string) => {
    if (!value.includes(id)) onChange([...value, id])
    setText(''); setOpen(false)
    input.current?.focus()
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && list.length) { e.preventDefault(); setOpen(true); setHi(h => Math.min(h + 1, list.length - 1)); return }
    if (e.key === 'ArrowUp' && list.length) { e.preventDefault(); setHi(h => Math.max(h - 1, 0)); return }
    if (e.key === 'Escape') { setText(''); setOpen(false); return }
    if (e.key === 'Backspace' && !text && value.length) { onChange(value.slice(0, -1)); return }
    if (e.key === 'Enter') {
      e.preventDefault()
      const t = text.trim()
      if (!t) return
      const exact = exactName(t, options)
      if (exact) { add(exact.id); return }
      if (open && list[hi]) { add(list[hi].id); return }
      setOpen(false); setAsk(t)
    }
  }

  const r = input.current?.getBoundingClientRect()
  return (
    <div className="flex flex-wrap items-center gap-1">
      {value.map(id => (
        <span key={id} className="inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-1.5 py-0.5 text-[11px] font-bold text-accent-ink">
          {nameOf(id)}
          {!locked && <button type="button" className="leading-none text-accent-ink/70 hover:text-bad" aria-label={`Take ${nameOf(id)} off ${label}`} onClick={() => onChange(value.filter(x => x !== id))}>×</button>}
        </span>
      ))}
      {!locked && (
        <input ref={input} value={text} aria-label={`Who, ${label}`} placeholder={value.length ? '+' : 'Who?'}
          className="w-14 min-w-0 flex-1 rounded border border-ink/30 bg-surface-solid px-1 py-0.5 hover:border-ink/60 focus:border-accent text-[11px] text-ink outline-none placeholder:text-ink-faint focus:ring-2 focus:ring-accent"
          onChange={e => { setText(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onKeyDown={onKey} />
      )}
      {locked && !value.length && <span className="text-[11px] text-ink-faint">–</span>}
      {!locked && onAllWeek && value.length > 0 && (
        <button type="button" className="rounded border border-line px-1 text-[10px] font-bold text-ink-soft hover:bg-surface-alt hover:text-ink"
          title="Put this crew on every day from today in these 7 days. Each employee is left off on their weekly off day from HR." onClick={onAllWeek}>Same all week</button>
      )}
      {list.length > 0 && r && (
        <ul role="listbox" className={`${popover} fixed z-50 max-h-64 min-w-[180px] overflow-auto py-1 text-xs`} style={{ top: r.bottom + 2, left: r.left }}>
          {list.map((o, i) => (
            <li key={o.id} role="option" aria-selected={i === hi}
              className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-1.5 ${i === hi ? 'bg-accent-soft text-accent-ink' : 'hover:bg-surface-alt'}`}
              onMouseDown={e => { e.preventDefault(); add(o.id) }}>
              <b>{o.name}</b>{o.guest && <span className="text-[10px] text-ink-soft">not in MFlow</span>}
            </li>
          ))}
        </ul>
      )}
      {ask != null && <NewName text={ask} options={options} onPick={id => { setAsk(null); add(id) }} onCancel={() => { setAsk(null); input.current?.focus() }} />}
    </div>
  )
}

function NewName({ text, options, onPick, onCancel }: { text: string; options: NameOption[]; onPick: (id: string) => void; onCancel: () => void }) {
  const close = closeSpellings(text, options)
  const id = newGuestId(text)
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4" onKeyDown={e => { if (e.key === 'Escape') onCancel() }}>
      <div role="dialog" aria-modal="true" aria-labelledby="new-name-title" className={`${popover} flex w-full max-w-sm flex-col gap-3 p-4 text-sm`}>
        <h2 id="new-name-title" className="font-display text-base font-bold">“{text}” is not on the list</h2>
        {close.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-ink-soft">Did you mean</span>
            <div className="flex flex-wrap gap-1.5">
              {close.map(o => <button key={o.id} type="button" className={btn} onClick={() => onPick(o.id)}>{o.name}{o.guest ? ' (not in MFlow)' : ''}</button>)}
            </div>
          </div>
        )}
        <p className="text-xs text-ink-soft">A new name is someone not in MFlow, such as contract labour. Managers can rename or remove names in Setup → Names.</p>
        <div className="flex flex-wrap justify-end gap-2">
          {/* The cursor starts on Cancel, so a stray Enter adds nothing. */}
          <button type="button" className={btn} autoFocus onClick={onCancel}>Cancel</button>
          {id && <button type="button" className={btnPrimary} onClick={() => onPick(id)}>Add “{text.replace(/\s+/g, ' ').trim().slice(0, 40)}” as a new name</button>}
        </div>
      </div>
    </div>
  )
}
