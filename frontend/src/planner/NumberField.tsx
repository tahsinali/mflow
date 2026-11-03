import { useEffect, useRef, useState } from 'react'
import { sumOf, sumTyping } from './sum'

// A number box you can clear and retype. The text is kept as typed (empty is fine) and only valid numbers
// reach the form; the min / max / rounding apply when you leave the box. Forcing a minimum on every keystroke
// put a digit back the moment the last one was deleted (Tahsin, 2026-10-16).
// Adds up as you type: "24+24=" becomes 48, and a sum left without "=" is added up when you leave (sum.ts). A text box,
// not type=number, which refuses "+".
export default function NumberField({ value, onValue, min = 0, max = 1_000_000, integer = false, className = '', ...rest }: {
  value: number | null | undefined; onValue: (n: number) => void
  min?: number; max?: number; step?: number; integer?: boolean; className?: string; 'aria-label'?: string
}) {
  const [text, setText] = useState(value == null ? '' : String(value))
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setText(value == null ? '' : String(value)) }, [value])
  const clamp = (n: number) => { const r = integer ? Math.round(n) : n; return Math.min(max, Math.max(min, r)) }
  return (
    <input type="text" inputMode="decimal" className={className} aria-label={rest['aria-label']} value={text}
      title="A number, or add up as you type: 24+24= gives 48"
      onFocus={() => { focused.current = true }}
      onChange={e => {
        const t = sumTyping(e.target.value, !integer)
        setText(t)
        const n = sumOf(t)
        if (n != null) onValue(n)
      }}
      onBlur={() => {
        focused.current = false
        const n = sumOf(text)
        const v = clamp(n == null ? (value ?? min) : n)
        setText(String(v))
        onValue(v)
      }} />
  )
}
