import { useState } from 'react'
import type { Person } from './types'
import { btn as b, btnPrimary, field, personChip, popover } from './ui'

interface Props {
  count: number; people: Person[]
  onEdit: () => void; onCopy: () => void; onCut: () => void; onPaste: () => void; onClear: () => void; onDone: () => void
  onAssign: (userIds: string[], replace: boolean) => void
}

// Fixed bottom bar while cells are selected. Assign opens a small picker: people → chips, replace by default.
export default function SelectionBar({ count, people, onEdit, onCopy, onCut, onPaste, onClear, onDone, onAssign }: Props) {
  const [assigning, setAssigning] = useState(false)
  const [who, setWho] = useState<string[]>([])
  const [replace, setReplace] = useState(true)
  const names = new Map(people.map(p => [p.userId, p.name]))
  return (
    <>
      {assigning && (
        <div role="dialog" aria-label="Assign people to selected cells"
          className={`${popover} fixed bottom-20 left-1/2 z-50 flex w-[260px] -translate-x-1/2 flex-col gap-2.5 p-3.5 print:hidden`}>
          <div className="font-display text-sm font-bold">Assign people to {count} cell{count === 1 ? '' : 's'}</div>
          <select className={field} aria-label="Add a person" value=""
            onChange={e => e.target.value && setWho(w => [...w, e.target.value])}>
            <option value="">{who.length ? 'Add another person…' : 'Choose a person…'}</option>
            {people.filter(p => !who.includes(p.userId)).map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}
          </select>
          <div className="flex flex-wrap gap-1.5">
            {who.map(u => <button key={u} type="button" onClick={() => setWho(w => w.filter(x => x !== u))} className={personChip}>{names.get(u)} ×</button>)}
          </div>
          <label className="flex items-center gap-1.5 text-xs font-bold text-ink-soft">
            <input type="checkbox" className="accent-accent" checked={replace} onChange={e => setReplace(e.target.checked)} /> Replace people already assigned
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className={b} onClick={() => setAssigning(false)}>Cancel</button>
            <button type="button" className={btnPrimary}
              onClick={() => { onAssign(who, replace); setAssigning(false); setWho([]) }}>Assign</button>
          </div>
        </div>
      )}
      <div role="toolbar" aria-label="Selected cells"
        className={`${popover} fixed bottom-[calc(16px+env(safe-area-inset-bottom,0px))] left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-1.5 px-2.5 py-2 print:hidden`}>
        <span className="px-1 text-xs font-bold">{count} cell{count === 1 ? '' : 's'} selected</span>
        {count === 1 && <button type="button" className={b} onClick={onEdit}>Edit</button>}
        <button type="button" className={b} onClick={() => setAssigning(true)}>Assign people…</button>
        <button type="button" className={b} onClick={onCut} title="Ctrl/Cmd+X">Cut</button>
        <button type="button" className={b} onClick={onCopy} title="Ctrl/Cmd+C">Copy</button>
        <button type="button" className={b} onClick={onPaste} title="Ctrl/Cmd+V — also pastes from Excel">Paste</button>
        <button type="button" className={b} onClick={onClear} title="Delete">Clear</button>
        <button type="button" className={b} onClick={onDone} aria-label="Clear selection">✕</button>
      </div>
    </>
  )
}
