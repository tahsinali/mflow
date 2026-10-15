import { useState } from 'react'

export interface OurSkuOption { code: string; label: string; count: number }
const NEW = '__new__'
const RE = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/
const norm = (s: string) => s.toUpperCase().replace(/\s+/g, '')

// Pick one of the existing catalog codes, or deliberately add a new one. A free-text box let a typo
// (MS-SHARBATI-1K) quietly become a second product in the Task Planner.
export default function OurSkuPicker({ value, codes, onChange, className = '' }: {
  value: string | null; codes: OurSkuOption[]; onChange: (code: string | null, isNew: boolean) => void; className?: string
}) {
  const known = !value || codes.some(c => c.code === value)
  const [adding, setAdding] = useState(!known)
  const [text, setText] = useState(known ? '' : value ?? '')
  const bad = text !== '' && !RE.test(text)
  return (
    <div className="flex flex-col gap-1">
      <select className={className} aria-label="Our SKU code" value={adding ? NEW : value ?? ''}
        onChange={e => {
          if (e.target.value === NEW) { setAdding(true); setText(''); return }
          setAdding(false); onChange(e.target.value || null, false)
        }}>
        <option value="">Our SKU code: none (not grouped)</option>
        {codes.map(c => <option key={c.code} value={c.code}>{c.code} · {c.label}{c.count > 1 ? ` (${c.count} SKUs)` : ''}</option>)}
        <option value={NEW}>＋ Add a new code…</option>
      </select>
      {adding && (
        <>
          <input className={className} value={text} placeholder="New code, e.g. MS-RAGI-500G" aria-label="New Our SKU code"
            onChange={e => { const t = norm(e.target.value); setText(t); if (RE.test(t)) onChange(t, true) }} />
          <span className={`text-[10px] ${bad ? 'text-bad' : 'text-ink-faint'}`}>
            {bad ? 'Letters, digits and single dashes only, e.g. MS-RAGI-500G.' : 'Only add a code for a genuinely new product. Check the list first.'}
          </span>
        </>
      )}
    </div>
  )
}
