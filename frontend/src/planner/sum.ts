// Adding up in a number box (Tahsin 2026-11-03): type "24+24=" and the box becomes 48 — counts come in per crate or
// per person, and the sum was being done on a phone calculator. "=" adds up as you type; leaving or saving the box
// adds up whatever is there, so "24+24" without the "=" is 48 too.

/** Typed text kept to digits, "." (when decimals are allowed) and "+"; a trailing "=" adds it up. */
export function sumTyping(raw: string, decimals = false): string {
  const kept = raw.replace(decimals ? /[^\d.+=]/g : /[^\d+=]/g, '')
  if (!kept.includes('=')) return kept
  const total = sumOf(kept.replace(/=/g, ''))
  return total == null ? kept.replace(/=/g, '') : String(total)
}

/** The number a box holds: a plain number or a sum of parts ("24+24"). null when empty or not a number. */
export function sumOf(text: string): number | null {
  const parts = text.split('+').map(p => p.trim()).filter(Boolean)
  if (!parts.length) return null
  let total = 0
  for (const p of parts) { const n = Number(p); if (!Number.isFinite(n)) return null; total += n }
  return Math.round(total * 1000) / 1000
}
