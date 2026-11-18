import { useEffect, useRef, useState } from 'react'

// Pick one or several clients (owner 2026-11-18: sometimes several clients are read combined).
// Nothing ticked = all clients. Closes on a click outside or Escape.
export default function ClientMultiSelect({ clients, value, onChange, className = '' }: {
  clients: string[]; value: string[]; onChange: (next: string[]) => void; className?: string
}) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const out = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', out); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', out); document.removeEventListener('keydown', esc) }
  }, [open])

  const label = value.length === 0 ? 'All clients' : value.length === 1 ? value[0] : `${value[0]} +${value.length - 1}`
  const toggle = (c: string) => onChange(value.includes(c) ? value.filter(x => x !== c) : [...value, c])

  return (
    <div ref={box} className="relative">
      <button type="button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(o => !o)}
        title={value.length > 1 ? value.join(', ') : undefined}
        className={`max-w-[14rem] truncate text-left ${className}`}>
        {label} ▾
      </button>
      {open && (
        <div role="listbox" aria-multiselectable="true"
          className="absolute left-0 z-40 mt-1 max-h-80 w-64 overflow-y-auto rounded-lg border border-line bg-surface-solid text-xs shadow-xl">
          <button type="button" onClick={() => onChange([])}
            className={`block w-full border-b border-line-soft px-3 py-2 text-left hover:bg-surface-alt ${value.length === 0 ? 'font-bold' : ''}`}>
            All clients
          </button>
          {clients.map(c => (
            <label key={c} className="flex cursor-pointer items-center gap-2 border-b border-line-soft px-3 py-2 hover:bg-surface-alt">
              <input type="checkbox" checked={value.includes(c)} onChange={() => toggle(c)} />
              <span className="truncate">{c}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}
