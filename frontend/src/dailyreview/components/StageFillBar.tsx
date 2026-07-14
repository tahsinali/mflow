import { useState } from 'react'

// Stage-fill bar: Milled → Sieved → Coded → Labeled → Packed → Shipped, left to right.
// Disjoint bands (each stage nests inside the previous): milled ⊇ sieved ⊇ coded ⊇ labeled ⊇ packed ⊇ shipped.
export const SHIPPED_COLOR = '#0d9488' // teal — "dispatched / out the door"

export function StageFillBar({ targetKg, milledKg, sievedKg, codedKg, labeledKg, packedKg, shippedKg }: { targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number }) {
  const [hover, setHover] = useState(false)
  const t = targetKg || 1
  const mMill = Math.min(milledKg, targetKg)
  const mSiev = Math.min(sievedKg, targetKg)
  const mCode = Math.min(codedKg, targetKg)
  const mLabl = Math.min(labeledKg, targetKg)
  const mPack = Math.min(packedKg, targetKg)
  const mShip = Math.min(shippedKg, targetKg)
  const mill = Math.max(0, mMill - mSiev) // milled, not yet sieved
  const siev = Math.max(0, mSiev - mCode) // sieved, not yet coded
  const code = Math.max(0, mCode - mLabl) // coded, not yet labeled
  const labl = Math.max(0, mLabl - mPack) // labeled, not yet packed
  const pack = Math.max(0, mPack - mShip) // packed, not yet shipped
  const ship = Math.max(0, mShip)         // shipped (dispatched)
  const pct = (v: number) => `${(v / t) * 100}%`
  const p = (v: number) => Math.round((v / t) * 100)
  // cumulative stage totals — each is the full amount reached at that stage (nested, not a band)
  const stages = [
    { label: 'Milled', kg: milledKg, color: 'var(--dr-millblue)' },
    { label: 'Sieved', kg: sievedKg, color: 'var(--dr-sievamber)' },
    { label: 'Coded', kg: codedKg, color: 'var(--dr-purple)' },
    { label: 'Labeled', kg: labeledKg, color: 'var(--dr-blue)' },
    { label: 'Packed', kg: packedKg, color: 'var(--dr-green)' },
    { label: 'Shipped', kg: shippedKg, color: SHIPPED_COLOR },
  ]
  return (
    <div
      className="relative h-6"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div className="flex h-full w-full overflow-hidden rounded-md" style={{ background: 'var(--dr-track)' }}>
        <div style={{ width: pct(mill), background: 'var(--dr-millblue)' }} />
        <div style={{ width: pct(siev), background: 'var(--dr-sievamber)' }} />
        <div style={{ width: pct(code), background: 'var(--dr-purple)' }} />
        <div style={{ width: pct(labl), background: 'var(--dr-blue)' }} />
        <div style={{ width: pct(pack), background: 'var(--dr-green)' }} />
        <div style={{ width: pct(ship), background: SHIPPED_COLOR }} />
      </div>
      <div className="absolute right-0 top-0 bottom-0 w-[3px] z-10" style={{ background: 'var(--dr-marker)' }} />
      {hover && (
        <div
          style={{
            position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, zIndex: 50, pointerEvents: 'none',
            background: 'var(--dr-card)', color: 'var(--dr-ink)', border: '1px solid var(--dr-track)',
            borderRadius: 8, padding: '8px 10px', boxShadow: '0 6px 20px rgba(0,0,0,.18)', fontSize: 12, whiteSpace: 'nowrap',
          }}
        >
          {stages.map((s) => (
            <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '2px 0' }}>
              <span style={{ width: 9, height: 9, borderRadius: 2, background: s.color, display: 'inline-block' }} />
              <span style={{ width: 52 }}>{s.label}</span>
              <b>{Math.round(s.kg).toLocaleString()} kg</b>
              <span style={{ color: 'var(--dr-muted)' }}>· {p(s.kg)}%</span>
            </div>
          ))}
          <div style={{ marginTop: 4, color: 'var(--dr-muted)', borderTop: '1px solid var(--dr-track)', paddingTop: 4 }}>
            Target {Math.round(targetKg).toLocaleString()} kg
          </div>
        </div>
      )}
    </div>
  )
}
