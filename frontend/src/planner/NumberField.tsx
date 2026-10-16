import { useEffect, useRef, useState } from 'react'

// A number box you can clear and retype. The text is kept as typed (empty is fine) and only valid numbers
// reach the form; the min / max / rounding apply when you leave the box. Forcing a minimum on every keystroke
// put a digit back the moment the last one was deleted (Tahsin, 2026-10-16).
export default function NumberField({ value, onValue, min = 0, max = 1_000_000, step = 1, integer = false, className = '', ...rest }: {
  value: number | null | undefined; onValue: (n: number) => void
  min?: number; max?: number; step?: number; integer?: boolean; className?: string; 'aria-label'?: string
}) {
  const [text, setText] = useState(value == null ? '' : String(value))
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setText(value == null ? '' : String(value)) }, [value])
  const clamp = (n: number) => { const r = integer ? Math.round(n) : n; return Math.min(max, Math.max(min, r)) }
  return (
    <input type="number" inputMode="decimal" min={min} max={max} step={step === 1 ? 1 : 'any'} className={className} aria-label={rest['aria-label']} value={text}
      onFocus={() => { focused.current = true }}
      onChange={e => {
        setText(e.target.value)
        const n = Number(e.target.value)
        if (e.target.value.trim() !== '' && Number.isFinite(n)) onValue(n)
      }}
      onBlur={() => {
        focused.current = false
        const n = Number(text)
        const v = clamp(text.trim() === '' || !Number.isFinite(n) ? (value ?? min) : n)
        setText(String(v))
        onValue(v)
      }} />
  )
}
