import { useState } from 'react'

// Minimal shape a material needs to render in the picker. Both the catalog page's full Material
// and the BOM builder's lighter Material satisfy this.
export interface ComboMaterial { _id: string; name: string; size?: string; category: string }

export const CATEGORY_LABELS: Record<string, string> = {
  printed_pouch: 'Printed pouch', blank_pouch: 'Blank pouch', jar: 'Jar',
  front_label: 'Front label', back_label: 'Back label', jar_label: 'Jar label', consumable: 'Consumable',
}
export const categoryLabel = (m: ComboMaterial) => CATEGORY_LABELS[m.category] ?? m.category

// Searchable material picker: the plain name isn't unique (e.g. Turmeric has a front label, back
// label, jar and jar-label), so we surface the category, sort by name → category, and let the user
// filter by typing keywords.
export function MaterialCombobox({ items, value, onChange, placeholder = 'Search material by name or category…', inputClassName }: {
  items: ComboMaterial[]
  value: string
  onChange: (id: string) => void
  placeholder?: string
  inputClassName?: string
}) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const selected = items.find(m => m._id === value) ?? null

  const sorted = [...items].sort((a, b) =>
    a.name.localeCompare(b.name) || categoryLabel(a).localeCompare(categoryLabel(b))
  )
  const q = query.trim().toLowerCase()
  const filtered = q
    ? sorted.filter(m => `${m.name} ${m.size ?? ''} ${categoryLabel(m)}`.toLowerCase().includes(q))
    : sorted

  const displayFor = (m: ComboMaterial) => `${m.name}${m.size ? ` ${m.size}` : ''} — ${categoryLabel(m)}`

  return (
    <div className="relative">
      <input
        type="text"
        placeholder={placeholder}
        value={open ? query : (selected ? displayFor(selected) : '')}
        onChange={e => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => { setQuery(''); setOpen(true) }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        className={inputClassName ?? 'w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-800 bg-white'}
      />
      {open && (
        <ul className="absolute z-10 mt-1 w-full max-h-60 overflow-auto bg-white border border-gray-200 rounded-lg shadow-lg text-sm">
          {filtered.length === 0 && (
            <li className="px-3 py-2 text-gray-400">No matches</li>
          )}
          {filtered.map(m => (
            <li
              key={m._id}
              onMouseDown={() => { onChange(m._id); setQuery(''); setOpen(false) }}
              className={`px-3 py-2 cursor-pointer flex justify-between gap-2 hover:bg-teal-50 ${m._id === value ? 'bg-teal-50 font-medium' : ''}`}
            >
              <span className="text-gray-900">{m.name}{m.size ? ` ${m.size}` : ''}</span>
              <span className="text-xs text-gray-500 whitespace-nowrap">{categoryLabel(m)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
