import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { DailyReviewPayload } from '../api'
import { StageFillBar, SHIPPED_COLOR } from '../components/StageFillBar'

// ── helpers ──────────────────────────────────────────────────────────────────

function stageName(stage: string): string {
  const map: Record<string, string> = {
    milled: 'Milled',
    sieved: 'Sieved',
    batch_coded: 'Batch-coded',
    labeled: 'Labeled',
    packed: 'Packed',
    dispatched: 'Dispatched',
  }
  return map[stage] ?? stage
}

function deltaText(deltaPct: number | null): string {
  if (deltaPct === null) return '—'
  const sign = deltaPct >= 0 ? '▲' : '▼'
  return `${sign} ${Math.abs(deltaPct)}% vs prior period`
}

// dispatch date → readable IST date, no time (e.g. "Tue, 14 Jul")
function fmtDispatch(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit' })
}

// ── sub-components ────────────────────────────────────────────────────────────

function ThroughputTiles({ tiles }: { tiles: DailyReviewPayload['production']['throughput24h'] }) {
  // Click a tile to drill into WHICH jobs made up its number (e.g. what got labeled today).
  const [open, setOpen] = useState<string | null>(null)
  const active = tiles.find((t) => t.stage === open) ?? null
  return (
    <>
      <div className="dr-tiles">
        {tiles.map((tile) => {
          const isUp = tile.deltaPct !== null && tile.deltaPct >= 0
          const isDown = tile.deltaPct !== null && tile.deltaPct < 0
          const isSel = tile.stage === open
          const hasDetail = tile.breakdown.length > 0
          return (
            <div
              key={tile.stage}
              onClick={() => hasDetail && setOpen(isSel ? null : tile.stage)}
              style={{
                background: 'var(--dr-card)',
                border: `1px solid ${isSel ? 'var(--dr-accent)' : 'var(--dr-line)'}`,
                boxShadow: isSel ? '0 0 0 1px var(--dr-accent)' : 'none',
                borderRadius: '12px',
                padding: '12px 14px',
                cursor: hasDetail ? 'pointer' : 'default',
              }}
            >
              {/* headline value + unit */}
              <div style={{ fontSize: '26px', fontWeight: 800, lineHeight: 1 }}>
                {Math.round(tile.value).toLocaleString()}
                <span style={{ fontSize: '14px', color: 'var(--dr-muted)', fontWeight: 600, marginLeft: '2px' }}>
                  {tile.unit}
                </span>
              </div>
              {/* label = stage name */}
              <div style={{ fontSize: '12.5px', color: 'var(--dr-ink)', marginTop: '4px', fontWeight: 600 }}>
                {stageName(tile.stage)}
              </div>
              {/* count sub-label */}
              <div style={{ fontSize: '10px', color: '#9aa1ab', marginTop: '2px', textTransform: 'uppercase', letterSpacing: '0.3px' }}>
                {tile.countLabel}
              </div>
              {/* delta */}
              <div
                style={{
                  fontSize: '11.5px', fontWeight: 700, marginTop: '6px', display: 'flex', alignItems: 'center', gap: '4px',
                  color: isUp ? 'var(--dr-green)' : isDown ? 'var(--dr-red)' : 'var(--dr-muted)',
                }}
              >
                {tile.deltaPct === null ? <span style={{ fontWeight: 400, color: 'var(--dr-muted)' }}>—</span> : deltaText(tile.deltaPct)}
              </div>
              {/* drill affordance */}
              {hasDetail && (
                <div style={{ fontSize: '9.5px', color: 'var(--dr-accent)', marginTop: '5px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.3px' }}>
                  {isSel ? '▲ hide' : '▼ what & where'}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* breakdown panel for the selected tile */}
      {active && (
        <div style={{ background: 'var(--dr-card)', border: '1px solid var(--dr-line)', borderRadius: '12px', padding: '12px 14px', marginBottom: '14px' }}>
          <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '8px' }}>
            {stageName(active.stage)} · {Math.round(active.value).toLocaleString()} {active.unit} — by job
          </div>
          {active.breakdown.length === 0 ? (
            <p style={{ color: 'var(--dr-muted)', fontSize: '12.5px' }}>No per-job detail.</p>
          ) : (
            active.breakdown.map((b, i) => (
              <div
                key={`${b.shortId ?? ''}-${i}`}
                style={{
                  display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '12px',
                  fontSize: '12.5px', padding: '4px 0',
                  borderTop: i ? '1px solid var(--dr-line)' : 'none',
                }}
              >
                <span style={{ minWidth: 0 }}>
                  <b style={{ fontFamily: 'ui-monospace, monospace', color: 'var(--dr-ink)' }}>{b.shortId ?? '—'}</b>{' '}
                  {b.client && <span style={{ color: 'var(--dr-ink)', fontWeight: 600 }}>{b.client} · </span>}
                  <span style={{ color: 'var(--dr-muted)' }}>{b.label}</span>
                </span>
                <b style={{ whiteSpace: 'nowrap' }}>
                  {b.qty.toLocaleString()}
                  {b.target > 0 && <span style={{ color: 'var(--dr-muted)', fontWeight: 400 }}> of {b.target.toLocaleString()}</span>}
                  {' '}{active.unit}
                </b>
              </div>
            ))
          )}
        </div>
      )}
    </>
  )
}

// ── product-row used in both panels ──────────────────────────────────────────

interface ProdRowProps {
  product: string
  subLabel?: string
  targetKg: number
  milledKg: number
  sievedKg: number
  codedKg: number
  labeledKg: number
  packedKg: number
  shippedKg: number
  targetUnits?: number
  codedUnits?: number
  labeledUnits?: number
}

function ProdRow({ product, subLabel, targetKg, milledKg, sievedKg, codedKg, labeledKg, packedKg, shippedKg, targetUnits, codedUnits, labeledUnits }: ProdRowProps) {
  const safeTarget = targetKg || 1
  const pct = Math.round((packedKg / safeTarget) * 100)
  return (
    <div className="dr-prodrow">
      {/* product name */}
      <div style={{ fontWeight: 600 }}>
        {product}
        {subLabel && (
          <small
            style={{
              display: 'block',
              color: 'var(--dr-muted)',
              fontWeight: 400,
              fontSize: '11px',
            }}
          >
            {subLabel}
          </small>
        )}
      </div>
      {/* fill bar */}
      <div className="dr-bar">
        <StageFillBar
          targetKg={targetKg}
          milledKg={milledKg}
          sievedKg={sievedKg}
          codedKg={codedKg}
          labeledKg={labeledKg}
          packedKg={packedKg}
          shippedKg={shippedKg}
          targetUnits={targetUnits}
          codedUnits={codedUnits}
          labeledUnits={labeledUnits}
        />
      </div>
      {/* meta */}
      <div className="dr-meta" style={{ fontSize: '12px', color: 'var(--dr-muted)', textAlign: 'right' }}>
        <b style={{ color: 'var(--dr-ink)' }}>
          {Math.round(packedKg).toLocaleString()} / {Math.round(targetKg).toLocaleString()} kg
        </b>{' '}
        · {pct}%
      </div>
    </div>
  )
}

// ── stage legend ──────────────────────────────────────────────────────────────

function StageLegend() {
  const items: { color: string; label: string }[] = [
    { color: 'var(--dr-millblue)', label: 'Milled, not sieved' },
    { color: 'var(--dr-sievamber)', label: 'Sieved, not coded' },
    { color: 'var(--dr-purple)', label: 'Coded, not labeled' },
    { color: 'var(--dr-blue)', label: 'Labeled, not packed' },
    { color: 'var(--dr-green)', label: 'Packed, not shipped' },
    { color: SHIPPED_COLOR, label: 'Shipped (dispatched)' },
    { color: 'var(--dr-track)', label: 'Not started' },
  ]
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '14px',
        fontSize: '12px',
        color: 'var(--dr-muted)',
        margin: '10px 0 2px',
      }}
    >
      {items.map((it) => (
        <span key={it.label} style={{ display: 'flex', alignItems: 'center' }}>
          <i
            style={{
              display: 'inline-block',
              width: '10px',
              height: '10px',
              borderRadius: '3px',
              marginRight: '5px',
              background: it.color,
            }}
          />
          {it.label}
        </span>
      ))}
      <span>▮ right edge = target · solid green reaches it at 100% packed</span>
    </div>
  )
}

// ── main export ───────────────────────────────────────────────────────────────

export function ProductionProgress({
  production,
}: {
  production: DailyReviewPayload['production']
}) {
  const chips = [
    { key: 'all', label: 'All open SOs' },
    ...production.orders.map((o) => ({ key: o.soCode, label: o.soCode })),
  ]

  // Default focus = the first SO due for dispatch TODAY; if none today, the next one due (soonest
  // future). orders are sorted ascending by dispatch date, so findIndex gives the earliest match.
  // +1 skips the leading "All open SOs" chip; fall back to "All" when nothing is due today/ahead.
  const defaultIdx = (() => {
    const orders = production.orders
    let i = orders.findIndex((o) => o.bucket === 'today')
    if (i < 0) i = orders.findIndex((o) => o.bucket === 'future')
    return i >= 0 ? i + 1 : 0
  })()

  const [idx, setIdx] = useState(defaultIdx)

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') setIdx((i) => Math.max(0, i - 1))
      if (e.key === 'ArrowRight') setIdx((i) => Math.min(chips.length - 1, i + 1))
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [chips.length])

  // clamp in case orders array shrinks
  const safeIdx = Math.min(idx, chips.length - 1)
  const active = chips[safeIdx]

  // "All open SOs" panel — sorted worst-first (lowest packed ratio first)
  const allRows = [...production.allOpenByProduct].sort((a, b) => {
    const ra = a.targetKg > 0 ? a.packedKg / a.targetKg : 0
    const rb = b.targetKg > 0 ? b.packedKg / b.targetKg : 0
    return ra - rb
  })

  // Find the order card for the active SO code
  const activeOrder =
    active.key === 'all' ? null : production.orders.find((o) => o.soCode === active.key)

  return (
    <section>
      {/* throughput tiles */}
      <div style={{ fontSize: '11.5px', color: 'var(--dr-muted)', margin: '0 0 10px' }}>
        Throughput · <b>since 12 AM yesterday</b>
      </div>

      {production.throughput24h.length > 0 ? (
        <ThroughputTiles tiles={production.throughput24h} />
      ) : (
        <p style={{ color: 'var(--dr-muted)', fontSize: '13px', marginBottom: '14px' }}>
          No throughput data yet.
        </p>
      )}

      {/* SO carousel card */}
      <div
        style={{
          background: 'var(--dr-card)',
          border: '1px solid var(--dr-line)',
          borderRadius: '14px',
          padding: '16px 18px',
        }}
      >
        {/* chip strip */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            overflowX: 'auto',
            padding: '6px 0',
            margin: '2px 0 6px',
          }}
        >
          {/* prev arrow */}
          <button
            onClick={() => setIdx((i) => Math.max(0, i - 1))}
            disabled={safeIdx === 0}
            style={{
              border: '1px solid var(--dr-line)',
              background: 'var(--dr-card)',
              borderRadius: '8px',
              padding: '8px 11px',
              cursor: safeIdx === 0 ? 'default' : 'pointer',
              color: 'var(--dr-muted)',
              flex: 'none',
              opacity: safeIdx === 0 ? 0.4 : 1,
            }}
            aria-label="Previous SO"
          >
            <ChevronLeft size={14} />
          </button>

          {/* chips */}
          {chips.map((chip, i) => {
            const isActive = i === safeIdx
            return (
              <button
                key={chip.key}
                onClick={() => setIdx(i)}
                style={{
                  flex: 'none',
                  border: isActive ? 'none' : '1px solid var(--dr-line)',
                  background: isActive ? 'var(--dr-accent)' : 'var(--dr-card)',
                  borderRadius: '10px',
                  padding: '8px 13px',
                  cursor: 'pointer',
                  fontSize: '12px',
                  color: isActive ? '#fff' : 'var(--dr-muted)',
                  textAlign: 'left',
                  minWidth: '104px',
                  fontWeight: chip.key === 'all' ? 600 : 400,
                }}
              >
                {chip.key === 'all' ? (
                  <>
                    {chip.label}{' '}
                    <span
                      style={{
                        fontSize: '11px',
                        background: isActive ? 'rgba(255,255,255,0.25)' : 'var(--dr-track)',
                        color: isActive ? '#fff' : 'var(--dr-badgefg)',
                        borderRadius: '999px',
                        padding: '1px 7px',
                        fontWeight: 700,
                        marginLeft: '4px',
                      }}
                    >
                      {production.orders.length}
                    </span>
                  </>
                ) : (
                  <>
                    <b
                      style={{
                        color: isActive ? '#fff' : 'var(--dr-ink)',
                        fontSize: '14px',
                        display: 'block',
                        lineHeight: 1.1,
                      }}
                    >
                      {chip.label}
                    </b>
                    {(() => {
                      const order = production.orders.find((o) => o.soCode === chip.key)
                      if (!order) return null
                      return (
                        <small
                          style={{
                            display: 'block',
                            fontSize: '10.5px',
                            color: isActive ? '#fff' : 'var(--dr-muted)',
                            marginTop: '2px',
                          }}
                        >
                          {order.customer} · {fmtDispatch(order.dispatchDate)}
                        </small>
                      )
                    })()}
                  </>
                )}
              </button>
            )
          })}

          {/* next arrow */}
          <button
            onClick={() => setIdx((i) => Math.min(chips.length - 1, i + 1))}
            disabled={safeIdx === chips.length - 1}
            style={{
              border: '1px solid var(--dr-line)',
              background: 'var(--dr-card)',
              borderRadius: '8px',
              padding: '8px 11px',
              cursor: safeIdx === chips.length - 1 ? 'default' : 'pointer',
              color: 'var(--dr-muted)',
              flex: 'none',
              opacity: safeIdx === chips.length - 1 ? 0.4 : 1,
            }}
            aria-label="Next SO"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        {/* hint */}
        <div style={{ fontSize: '11.5px', color: 'var(--dr-muted)', marginBottom: '12px' }}>
          Sales orders by dispatch date · use ◄ ► or your ← → arrow keys to step through ·{' '}
          <b>All</b> = product aggregate across open orders
        </div>

        {/* active panel */}
        {active.key === 'all' ? (
          <div>
            <h3
              style={{
                margin: '0 0 12px',
                fontSize: '13px',
                textTransform: 'uppercase',
                letterSpacing: '0.4px',
                color: 'var(--dr-muted)',
              }}
            >
              Fill vs target by product · across all open sales orders · worst-first
            </h3>
            {allRows.length === 0 ? (
              <p style={{ color: 'var(--dr-muted)', fontSize: '13px' }}>No open orders.</p>
            ) : (
              allRows.map((row) => (
                <ProdRow
                  key={row.product}
                  product={row.product}
                  subLabel={`${row.openSoCount} open SO${row.openSoCount !== 1 ? 's' : ''}`}
                  targetKg={row.targetKg}
                  milledKg={row.milledKg}
                  sievedKg={row.sievedKg}
                  codedKg={row.codedKg}
                  labeledKg={row.labeledKg}
                  packedKg={row.packedKg}
                  shippedKg={row.shippedKg}
                  targetUnits={row.targetUnits}
                  codedUnits={row.codedUnits}
                  labeledUnits={row.labeledUnits}
                />
              ))
            )}
          </div>
        ) : activeOrder ? (
          <div>
            <div
              style={{
                fontSize: '13px',
                fontWeight: 700,
                margin: '0 0 10px',
                paddingBottom: '8px',
                borderBottom: '1px solid var(--dr-line)',
              }}
            >
              {activeOrder.soCode} · {activeOrder.customer}
              <span style={{ color: 'var(--dr-accent)', fontWeight: 800, marginLeft: '8px' }}>
                📅 dispatch {fmtDispatch(activeOrder.dispatchDate)}
              </span>
              <span style={{ color: 'var(--dr-muted)', fontWeight: 400 }}>
                {' '}· {activeOrder.lines.length} line{activeOrder.lines.length !== 1 ? 's' : ''}
              </span>
              {activeOrder.poNumbers.length > 0 && (
                <div style={{ fontSize: '11.5px', fontWeight: 400, color: 'var(--dr-muted)', marginTop: '3px' }}>
                  PO {activeOrder.poNumbers.join(', ')}
                </div>
              )}
            </div>
            {/* prominent whole-SO roll-up: shipped vs required, units + kg */}
            {activeOrder.totals && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: '24px',
                  flexWrap: 'wrap',
                  margin: '0 0 14px',
                  padding: '10px 14px',
                  background: 'var(--dr-greenbg)',
                  borderRadius: '8px',
                }}
              >
                <span style={{ fontSize: '10.5px', textTransform: 'uppercase', letterSpacing: '0.5px', fontWeight: 700, color: 'var(--dr-muted)' }}>
                  Shipped vs required
                </span>
                <span style={{ fontSize: '20px', fontWeight: 800, color: 'var(--dr-ink)', lineHeight: 1 }}>
                  {Math.round(activeOrder.totals.shippedUnits).toLocaleString()} / {Math.round(activeOrder.totals.requiredUnits).toLocaleString()}
                  <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dr-muted)', marginLeft: '4px' }}>units</span>
                </span>
                <span style={{ fontSize: '20px', fontWeight: 800, color: 'var(--dr-ink)', lineHeight: 1 }}>
                  {Math.round(activeOrder.totals.shippedKg).toLocaleString()} / {Math.round(activeOrder.totals.requiredKg).toLocaleString()}
                  <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dr-muted)', marginLeft: '4px' }}>kg</span>
                </span>
                <span style={{ marginLeft: 'auto', fontSize: '14px', fontWeight: 800, color: SHIPPED_COLOR }}>
                  {Math.round((activeOrder.totals.shippedKg / (activeOrder.totals.requiredKg || 1)) * 100)}% shipped
                </span>
              </div>
            )}
            {activeOrder.lines.length === 0 ? (
              <p style={{ color: 'var(--dr-muted)', fontSize: '13px' }}>No lines on this order.</p>
            ) : (
              activeOrder.lines.map((line, i) => (
                <ProdRow
                  key={i}
                  product={line.product}
                  targetKg={line.targetKg}
                  milledKg={line.milledKg}
                  sievedKg={line.sievedKg}
                  codedKg={line.codedKg}
                  labeledKg={line.labeledKg}
                  packedKg={line.packedKg}
                  shippedKg={line.shippedKg}
                  targetUnits={line.targetUnits}
                  codedUnits={line.codedUnits}
                  labeledUnits={line.labeledUnits}
                />
              ))
            )}
          </div>
        ) : (
          <p style={{ color: 'var(--dr-muted)', fontSize: '13px' }}>Order not found.</p>
        )}

        {/* stage legend */}
        <StageLegend />
      </div>
    </section>
  )
}
