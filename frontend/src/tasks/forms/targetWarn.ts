// Warn before completing a count-based packing task when the logged total doesn't match
// the job's unit target (under or over). Returns true to proceed, false to abort.
// No-op (proceeds) when the target is unknown or exactly met. Mirrors the siever's
// completion guard in SieveRunForm (which uses a 5% kg tolerance; packing is exact units).
export function confirmOnTargetMismatch(total: number, target: number | null, noun = 'units'): boolean {
  if (target == null || target <= 0 || total === target) return true
  const diff = total - target
  const msg = diff > 0
    ? `You've logged ${total} ${noun} — ${diff} over the target of ${target}. Complete anyway?`
    : `You've logged ${total} of ${target} ${noun} (${-diff} short). Complete anyway?`
  return window.confirm(msg)
}
