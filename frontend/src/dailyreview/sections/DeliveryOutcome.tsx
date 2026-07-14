import { useState } from 'react'
import { PieChart, Pie, Cell, LineChart, Line } from 'recharts'
import type { OutcomeSection, LaggedLine } from '../api'

// ── helpers ───────────────────────────────────────────────────────────────────

function formatDueDate(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit' })
}

function reasonLabel(reason: LaggedLine['reason']): string {
  if (reason === 'late') return 'late'
  if (reason === 'short') return 'short'
  return 'expired'
}

function reasonChipStyle(reason: LaggedLine['reason']): React.CSSProperties {
  const isRed = reason === 'short' || reason === 'expired'
  return {
    fontSize: '11.5px',
    fontWeight: 600,
    padding: '3px 9px',
    borderRadius: '999px',
    whiteSpace: 'nowrap' as const,
    background: isRed ? 'var(--dr-redbg)' : 'var(--dr-amberbg)',
    color: isRed ? 'var(--dr-red)' : 'var(--dr-amber)',
  }
}

// ── main export ───────────────────────────────────────────────────────────────

export function DeliveryOutcome({ outcome }: { outcome: OutcomeSection }) {
  const [mode, setMode] = useState<'count' | 'kg'>('count')
  const rawRate = mode === 'count' ? outcome.onTimeRate : outcome.onTimeRateKg
  const noData = rawRate === null
  const rate = rawRate ?? 0
  const donut = [{ v: rate }, { v: 100 - rate }]
  const spark = outcome.sparkline7d.map((v, i) => ({ i, v }))

  return (
    <section>
      <div
        style={{
          display: 'grid',
          // two cards side-by-side on wide screens; stack on phones (min() avoids overflow)
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))',
          gap: '16px',
        }}
      >
        {/* ── LEFT CARD: donut + sparkline ──────────────────────────────────── */}
        <div
          style={{
            background: 'var(--dr-card)',
            border: '1px solid var(--dr-line)',
            borderRadius: '14px',
            padding: '16px 18px',
          }}
        >
          {/* count / kg toggle */}
          <div style={{ display: 'inline-flex', border: '1px solid var(--dr-line)', borderRadius: '8px', overflow: 'hidden', fontSize: '12px', marginBottom: '10px' }}>
            {(['count', 'kg'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                style={{
                  border: 'none', cursor: 'pointer', padding: '5px 12px', font: 'inherit', fontSize: '12px',
                  background: mode === m ? 'var(--dr-ink)' : 'transparent',
                  color: mode === m ? 'var(--dr-card)' : 'var(--dr-muted)',
                }}
              >
                {m === 'count' ? 'Count' : 'kg'}
              </button>
            ))}
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '18px',
            }}
          >
            {/* donut wrapper — position relative so center overlay works */}
            <div style={{ position: 'relative', width: '150px', height: '150px', flexShrink: 0 }}>
              <PieChart width={150} height={150}>
                <Pie
                  data={donut}
                  dataKey="v"
                  innerRadius={52}
                  outerRadius={70}
                  startAngle={90}
                  endAngle={-270}
                  stroke="none"
                  isAnimationActive={false}
                >
                  <Cell fill="var(--dr-green)" />
                  <Cell fill="var(--dr-track)" />
                </Pie>
              </PieChart>
              {/* center overlay */}
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'grid',
                  placeContent: 'center',
                  textAlign: 'center',
                  pointerEvents: 'none',
                }}
              >
                <div style={{ fontSize: '34px', fontWeight: 800, lineHeight: 1 }}>
                  {noData ? '—' : `${rate}%`}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--dr-muted)', marginTop: '3px' }}>
                  on-time · 7d
                </div>
              </div>
            </div>

            {/* metric side: caption + sparkline */}
            <div style={{ fontSize: '12px', color: 'var(--dr-muted)' }}>
              on-time lines
              <b
                style={{
                  display: 'block',
                  fontSize: '20px',
                  color: 'var(--dr-ink)',
                  fontWeight: 700,
                }}
              >
                {noData ? '—' : `${outcome.lines.onTime} / ${outcome.lines.total}`}
              </b>
              <div style={{ marginTop: '8px' }}>
                7-day trend
                {spark.length > 0 && (
                  <div style={{ display: 'block', marginTop: '4px' }}>
                    <LineChart width={150} height={40} data={spark}>
                      <Line
                        type="monotone"
                        dataKey="v"
                        stroke="var(--dr-green)"
                        dot={false}
                        strokeWidth={2}
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* footer caption */}
          <div
            style={{
              color: 'var(--dr-muted)',
              fontSize: '12px',
              marginTop: '8px',
              borderTop: '1px solid var(--dr-line)',
              paddingTop: '8px',
            }}
          >
            On-time = an order-line fully shipped by its dispatch date · window = rolling last 7 days
          </div>
        </div>

        {/* ── RIGHT CARD: What lagged ───────────────────────────────────────── */}
        <div
          style={{
            background: 'var(--dr-card)',
            border: '1px solid var(--dr-line)',
            borderRadius: '14px',
            padding: '16px 18px',
          }}
        >
          <h3
            style={{
              margin: '0 0 12px',
              fontSize: '13px',
              textTransform: 'uppercase',
              letterSpacing: '0.4px',
              color: 'var(--dr-muted)',
            }}
          >
            What lagged{' '}
            <span
              style={{
                textTransform: 'none',
                fontWeight: 400,
                color: 'var(--dr-muted)',
              }}
            >
              — lines that missed their dispatch date
            </span>
          </h3>

          {noData || outcome.lagged.length === 0 ? (
            <p style={{ color: 'var(--dr-muted)', fontSize: '13px', margin: 0 }}>
              {noData ? 'No due lines in this window.' : 'Nothing lagged — all lines shipped on time.'}
            </p>
          ) : (
            outcome.lagged.map((row, i) => {
              const isFirst = i === 0
              return (
                <div
                  key={`${row.soCode}-${row.product}-${i}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '9px 0',
                    borderTop: isFirst ? 'none' : '1px solid var(--dr-line)',
                    fontSize: '13.5px',
                  }}
                >
                  {/* reason chip */}
                  <span style={reasonChipStyle(row.reason)}>{reasonLabel(row.reason)}</span>

                  {/* content */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {row.soCode} · {row.customer} · {row.product}
                    </div>
                    <div style={{ color: 'var(--dr-muted)', fontSize: '12.5px' }}>
                      due {formatDueDate(row.dueDate)}
                      {row.gapKg > 0 ? ` · ${row.gapKg} kg short` : ''}
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
    </section>
  )
}
