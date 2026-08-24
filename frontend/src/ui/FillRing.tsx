// Circular progress read-out — used wherever a single completion % needs to read at a glance
// (fill rate, task progress, …). null = not yet meaningful (e.g. no GRN in yet), shown as a dash.
export default function FillRing({ pct, label }: { pct: number | null; label: string }) {
  if (pct == null) return <span className="text-ink-faint">—</span>
  const clamped = Math.max(0, Math.min(100, pct))
  const tone = clamped >= 95 ? 'stroke-good' : clamped < 85 ? 'stroke-bad' : 'stroke-accent'
  const dash = `${(clamped * 0.9739).toFixed(2)} 999`
  return (
    <span className="inline-flex items-center justify-end gap-1.5">
      <svg viewBox="0 0 36 36" width="24" height="24" className="-rotate-90 flex-none">
        <circle cx="18" cy="18" r="15.5" fill="none" strokeWidth={3} className="stroke-line" />
        <circle cx="18" cy="18" r="15.5" fill="none" strokeWidth={3} strokeLinecap="round" strokeDasharray={dash} className={tone} />
      </svg>
      <span className="font-mono text-[11px] tabular-nums text-ink">{label}</span>
    </span>
  )
}
