import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Clock } from 'lucide-react'
import type { DailyReviewPayload, OrderCard, ThroughputTile } from '../api'
import { fetchThroughput } from '../api'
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
              {/* per-tile freshness: when this stage last logged in the window */}
              <div style={{ fontSize: '9.5px', color: '#9aa1ab', marginTop: '5px', display: 'flex', alignItems: 'center', gap: '3px' }}>
                <Clock size={10} style={{ opacity: 0.7, flex: 'none' }} />
                {tile.lastAt ? `Updated ${fmtUpdated(new Date(tile.lastAt))}` : 'No activity yet'}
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

// ── throughput window selector ────────────────────────────────────────────────

const PRESETS: { key: string; label: string; hours: number }[] = [
  { key: '1h',  label: '1 hour',   hours: 1 },
  { key: '6h',  label: '6 hours',  hours: 6 },
  { key: '24h', label: '24 hours', hours: 24 },
  { key: '3d',  label: '3 days',   hours: 72 },
  { key: '7d',  label: '7 days',   hours: 168 },
]

// IST-calendar-day boundaries for the "Today" / "Yesterday" presets (rolling-hour presets don't align
// to a day). istMidnight = the UTC instant of IST-00:00 for the IST day containing `d`.
const IST = 5.5 * 3600_000
const DAY = 24 * 3600_000
const istMidnight = (d: Date) => { const t = new Date(d.getTime() + IST); t.setUTCHours(0, 0, 0, 0); return new Date(t.getTime() - IST) }

// datetime-local value ("YYYY-MM-DDTHH:mm") from a Date, in the browser's local zone
function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}
const fmtStamp = (d: Date) =>
  d.toLocaleString('en-GB', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true })
// freshness stamp: numerals-only Indian date + 12h am/pm time, IST (e.g. "15/07/2026, 2:32 pm")
const fmtUpdated = (d: Date) =>
  d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })

// The initial payload carries a rolling last-24h window (the '24h' preset renders it without a
// round-trip); the view defaults to the IST calendar day ("Today"), which is fetched on mount.
// Any other choice fetches /daily-review/throughput for that [from, to).
function ThroughputSection({ initialTiles }: { initialTiles: ThroughputTile[] }) {
  const [tiles, setTiles] = useState<ThroughputTile[]>(initialTiles)
  const [rangeKey, setRangeKey] = useState('today')
  const [rangeLabel, setRangeLabel] = useState('today')
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [showCustom, setShowCustom] = useState(false)
  const [from, setFrom] = useState(() => toLocalInput(new Date(Date.now() - 24 * 3600_000)))
  const [to, setTo] = useState(() => toLocalInput(new Date()))

  const load = async (f: Date, t: Date, label: string, key: string) => {
    setLoading(true); setErr(null)
    try {
      const r = await fetchThroughput(f, t)
      setTiles(r.tiles); setRangeKey(key); setRangeLabel(label)
    } catch { setErr("Couldn't load that range.") }
    finally { setLoading(false) }
  }

  // Default the throughput view to today (IST calendar day), not the rolling-24h initial payload.
  useEffect(() => {
    const now = new Date()
    load(istMidnight(now), now, 'today', 'today')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const pickPreset = (p: typeof PRESETS[number]) => {
    setShowCustom(false)
    if (p.key === '24h') { setTiles(initialTiles); setRangeKey('24h'); setRangeLabel('last 24 hours'); setErr(null); return }
    const t = new Date(); const f = new Date(t.getTime() - p.hours * 3600_000)
    load(f, t, `last ${p.label}`, p.key)
  }

  // Calendar-day presets (Today / Yesterday) use IST-midnight boundaries, not a rolling-hour span.
  const pickDay = (key: 'today' | 'yesterday') => {
    setShowCustom(false)
    const now = new Date()
    const mid = istMidnight(now)
    if (key === 'today') { load(mid, now, 'today', 'today'); return }
    load(new Date(mid.getTime() - DAY), mid, 'yesterday', 'yesterday')
  }

  const applyCustom = () => {
    const f = new Date(from); const t = new Date(to)
    if (isNaN(f.getTime()) || isNaN(t.getTime()) || t <= f) { setErr('Pick a valid range — end must be after start.'); return }
    load(f, t, `${fmtStamp(f)} → ${fmtStamp(t)}`, 'custom')
  }

  const pill = (active: boolean): React.CSSProperties => ({
    border: `1px solid ${active ? 'var(--dr-accent)' : 'var(--dr-line)'}`,
    background: active ? 'var(--dr-accent)' : 'var(--dr-card)',
    color: active ? '#fff' : 'var(--dr-ink)',
    borderRadius: '999px', padding: '4px 12px', fontSize: '12px', fontWeight: 600, cursor: 'pointer',
  })

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', margin: '0 0 10px' }}>
        <span style={{ fontSize: '11.5px', color: 'var(--dr-muted)', marginRight: '2px' }}>Throughput ·</span>
        <button onClick={() => pickDay('today')} style={pill(rangeKey === 'today' && !showCustom)}>Today</button>
        <button onClick={() => pickDay('yesterday')} style={pill(rangeKey === 'yesterday' && !showCustom)}>Yesterday</button>
        {PRESETS.map(p => (
          <button key={p.key} onClick={() => pickPreset(p)} style={pill(rangeKey === p.key && !showCustom)}>{p.label}</button>
        ))}
        <button onClick={() => setShowCustom(s => !s)} style={pill(rangeKey === 'custom' || showCustom)}>Custom…</button>
        {loading && <span style={{ fontSize: '11.5px', color: 'var(--dr-muted)' }}>loading…</span>}
      </div>

      {showCustom && (
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', margin: '0 0 10px', fontSize: '12px', color: 'var(--dr-muted)' }}>
          <label>From <input type="datetime-local" value={from} max={to} onChange={e => setFrom(e.target.value)}
            style={{ border: '1px solid var(--dr-line)', borderRadius: '8px', padding: '4px 8px', font: 'inherit', background: 'var(--dr-card)', color: 'var(--dr-ink)' }} /></label>
          <label>To <input type="datetime-local" value={to} onChange={e => setTo(e.target.value)}
            style={{ border: '1px solid var(--dr-line)', borderRadius: '8px', padding: '4px 8px', font: 'inherit', background: 'var(--dr-card)', color: 'var(--dr-ink)' }} /></label>
          <button onClick={applyCustom} style={pill(false)}>Apply</button>
        </div>
      )}

      <div style={{ fontSize: '11.5px', color: 'var(--dr-muted)', margin: '0 0 10px' }}>
        Showing <b>{rangeLabel}</b> · delta vs the equal span before it · each tile shows when that stage last logged
      </div>
      {err && <p style={{ color: 'var(--dr-red)', fontSize: '12.5px', marginBottom: '10px' }}>{err}</p>}

      {tiles.length > 0 ? (
        <ThroughputTiles tiles={tiles} />
      ) : (
        <p style={{ color: 'var(--dr-muted)', fontSize: '13px', marginBottom: '14px' }}>No throughput data in this window.</p>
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
  // soCode (initials+month+day) is NOT unique: one customer with two SOs on the same dispatch date
  // yields two identical codes. Chips therefore key on the SO's own id and carry their order card
  // directly — looking an order back up by soCode resolved every colliding chip to the FIRST match,
  // so the later SO rendered the earlier one's numbers and was unreachable in the UI. Colliding
  // codes get a ·1/·2 suffix so the duplicates are tellable apart.
  const codeCounts = new Map<string, number>()
  for (const o of production.orders) codeCounts.set(o.soCode, (codeCounts.get(o.soCode) ?? 0) + 1)
  const codeSeen = new Map<string, number>()
  const chips: Array<{ key: string; label: string; order: OrderCard | null }> = [
    { key: 'all', label: 'All open SOs', order: null },
    ...production.orders.map((o) => {
      const n = (codeSeen.get(o.soCode) ?? 0) + 1
      codeSeen.set(o.soCode, n)
      return {
        key: o.id,
        label: (codeCounts.get(o.soCode) ?? 0) > 1 ? `${o.soCode} ·${n}` : o.soCode,
        order: o,
      }
    }),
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

  // The chip strip scrolls horizontally; the default-focused SO is often off-screen to the right, so
  // the strip would open scrolled to the left-most chip. Scroll the active chip into view whenever it
  // changes (incl. initial mount), keeping it centred. `inline: 'nearest'` block avoids page jump.
  const stripRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return
    const chip = strip.querySelector<HTMLElement>(`[data-chip-idx="${safeIdx}"]`)
    if (chip) chip.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' })
  }, [safeIdx])
  const active = chips[safeIdx]

  // "All open SOs" panel — sorted worst-first (lowest packed ratio first)
  const allRows = [...production.allOpenByProduct].sort((a, b) => {
    const ra = a.targetKg > 0 ? a.packedKg / a.targetKg : 0
    const rb = b.targetKg > 0 ? b.packedKg / b.targetKg : 0
    return ra - rb
  })

  // The chip carries its own order card — no soCode lookup (see the collision note above).
  const activeOrder = active.order

  return (
    <section>
      {/* throughput tiles with a selectable time window */}
      <ThroughputSection initialTiles={production.throughput24h} />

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
          ref={stripRef}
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
                data-chip-idx={i}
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
                      const order = chip.order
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
