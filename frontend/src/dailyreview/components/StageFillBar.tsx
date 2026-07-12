export function StageFillBar({ targetKg, milledKg, sievedKg, packedKg }: { targetKg: number; milledKg: number; sievedKg: number; packedKg: number }) {
  const t = targetKg || 1
  const pack = Math.max(0, Math.min(packedKg, targetKg))
  const siev = Math.max(0, Math.min(sievedKg, targetKg) - pack)
  const mill = Math.max(0, Math.min(milledKg, targetKg) - pack - siev)
  const pct = (v: number) => `${(v / t) * 100}%`
  return (
    <div className="relative flex h-6 overflow-hidden rounded-md" style={{ background: 'var(--dr-track)' }}>
      <div style={{ width: pct(mill), background: 'var(--dr-millblue)' }} />
      <div style={{ width: pct(siev), background: 'var(--dr-sievamber)' }} />
      <div style={{ width: pct(pack), background: 'var(--dr-green)' }} />
      <div className="absolute right-0 top-0 bottom-0 w-[3px] z-10" style={{ background: 'var(--dr-marker)' }} />
    </div>
  )
}
