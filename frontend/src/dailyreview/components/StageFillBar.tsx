// Stage-fill bar: Milled → Sieved → Packed → Shipped, left to right.
// Disjoint bands (each stage nests inside the previous): milled ⊇ sieved ⊇ packed ⊇ shipped.
export const SHIPPED_COLOR = '#0d9488' // teal — "dispatched / out the door"

export function StageFillBar({ targetKg, milledKg, sievedKg, packedKg, shippedKg }: { targetKg: number; milledKg: number; sievedKg: number; packedKg: number; shippedKg: number }) {
  const t = targetKg || 1
  const mMill = Math.min(milledKg, targetKg)
  const mSiev = Math.min(sievedKg, targetKg)
  const mPack = Math.min(packedKg, targetKg)
  const mShip = Math.min(shippedKg, targetKg)
  const mill = Math.max(0, mMill - mSiev) // milled, not yet sieved
  const siev = Math.max(0, mSiev - mPack) // sieved, not yet packed
  const pack = Math.max(0, mPack - mShip) // packed, not yet shipped
  const ship = Math.max(0, mShip)         // shipped (dispatched)
  const pct = (v: number) => `${(v / t) * 100}%`
  return (
    <div className="relative flex h-6 overflow-hidden rounded-md" style={{ background: 'var(--dr-track)' }}>
      <div style={{ width: pct(mill), background: 'var(--dr-millblue)' }} />
      <div style={{ width: pct(siev), background: 'var(--dr-sievamber)' }} />
      <div style={{ width: pct(pack), background: 'var(--dr-green)' }} />
      <div style={{ width: pct(ship), background: SHIPPED_COLOR }} />
      <div className="absolute right-0 top-0 bottom-0 w-[3px] z-10" style={{ background: 'var(--dr-marker)' }} />
    </div>
  )
}
