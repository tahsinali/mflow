import { useState } from 'react'
import type { Person } from './types'
import { GUEST_PREFIX, personName } from './view'
import { btn, field, personChip } from './ui'

const NEW = '__new__'

interface Props { people: Person[]; guests: string[]; value: string[]; onChange: (v: string[]) => void }

// Who does a cell: employees on the roster, people not in MFlow named recently, or a new name typed in
// (temporary / contract labour). A typed name that matches an employee picks that employee, so the
// same person never appears twice. Shared by the cell editor and "Assign people…".
export default function PersonPicker({ people, guests, value, onChange }: Props) {
  const [typing, setTyping] = useState(false)
  const [text, setText] = useState('')
  const names = new Map(people.map(p => [p.userId, p.name]))
  const add = (u: string) => { if (!value.includes(u)) onChange([...value, u]) }
  const addTyped = () => {
    const n = text.replace(/\s+/g, ' ').trim().slice(0, 40)
    if (!n) return
    const employee = people.find(p => p.name.toLowerCase() === n.toLowerCase())
    add(employee ? employee.userId : GUEST_PREFIX + n)
    setText(''); setTyping(false)
  }
  const otherGuests = guests.filter(g => !value.includes(g))
  return (
    <>
      <select className={field} aria-label="Add a person" title="Add a person; pick the last option for someone not in MFlow" value=""
        onChange={e => { const v = e.target.value; if (v === NEW) setTyping(true); else if (v) add(v) }}>
        <option value="">{value.length ? 'Add another person…' : 'Choose a person…'}</option>
        {people.filter(p => !value.includes(p.userId)).map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}
        {otherGuests.length > 0 && (
          <optgroup label="Not in MFlow">
            {otherGuests.map(g => <option key={g} value={g}>{personName(g, names)}</option>)}
          </optgroup>
        )}
        <option value={NEW}>＋ Add a name not in MFlow…</option>
      </select>
      {typing && (
        <div className="flex gap-1.5">
          {/* Enter adds the name (and must not submit the editor's form). */}
          <input autoFocus className={`${field} min-w-0 flex-1`} maxLength={40} placeholder="Name, e.g. Ravi (contract)"
            aria-label="Name of a person not in MFlow" value={text} onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTyped() } }} />
          <button type="button" className={btn} title="Add this name" onClick={addTyped} disabled={!text.trim()}>Add</button>
        </div>
      )}
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map(u => (
            <button key={u} type="button" onClick={() => onChange(value.filter(x => x !== u))}
              aria-label={`Remove ${personName(u, names)}`} title={`Remove ${personName(u, names)}`} className={personChip}>{personName(u, names)} ×</button>
          ))}
        </div>
      )}
    </>
  )
}
