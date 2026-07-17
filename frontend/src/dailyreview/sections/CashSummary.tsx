import type { CashTile } from '../api'

// Plant-manager-only cash tile on the Daily Review. Scalars only — a click-through opens the full
// Cash Flow timeline + receivables/payables lists at /accounts.

const cardStyle: React.CSSProperties = {
  background: 'var(--dr-card)', border: '1px solid var(--dr-line)', borderRadius: '14px', padding: '16px 18px',
}
const h3Style: React.CSSProperties = {
  margin: '0 0 12px', fontSize: '13px', textTransform: 'uppercase', letterSpacing: '0.4px',
  color: 'var(--dr-muted)', display: 'flex', alignItems: 'center', gap: '8px',
}

// Compact Indian-format rupees (₹1.2L / ₹3.4Cr) — the timeline uses the same scale.
function rupeesShort(n: number): string {
  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(2)}L`
  if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(1)}k`
  return `${sign}₹${Math.round(abs)}`
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'green' | 'red' | 'amber' }) {
  const color = tone === 'green' ? 'var(--dr-green)' : tone === 'red' ? 'var(--dr-red)' : tone === 'amber' ? 'var(--dr-amber)' : 'var(--dr-ink)'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 11, color: 'var(--dr-muted)', textTransform: 'uppercase', letterSpacing: '0.3px' }}>{label}</span>
      <span style={{ fontSize: 20, fontWeight: 700, color }}>{value}</span>
    </div>
  )
}

export function CashSummary({ cash }: { cash: CashTile }) {
  const net7Tone = cash.net7 >= 0 ? 'green' : 'red'
  return (
    <section style={cardStyle}>
      <h3 style={h3Style}>💰 Cash · next 7 days</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 16 }}>
        <Stat label="Money in (7d)" value={rupeesShort(cash.in7)} tone="green" />
        <Stat label="Money out (7d)" value={rupeesShort(cash.out7)} tone="red" />
        <Stat label="Net (7d)" value={rupeesShort(cash.net7)} tone={net7Tone} />
        <Stat label="Overdue to collect" value={rupeesShort(cash.overdueIn)} tone={cash.overdueIn > 0 ? 'amber' : undefined} />
        {cash.projectedBalance != null && (
          <Stat label="Projected balance" value={rupeesShort(cash.projectedBalance)} tone={cash.projectedBalance < 0 ? 'red' : undefined} />
        )}
      </div>
      <div style={{ marginTop: 14, display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
        <span style={{ fontSize: 12, color: 'var(--dr-muted)' }}>
          Receivables outstanding <b style={{ color: 'var(--dr-ink)' }}>{rupeesShort(cash.arOutstanding)}</b> ·
          {' '}Payables due <b style={{ color: 'var(--dr-ink)' }}>{rupeesShort(cash.apDue)}</b> ·
          {' '}Committed <b style={{ color: 'var(--dr-ink)' }}>{rupeesShort(cash.committed)}</b>
        </span>
        <a href="/accounts" style={{ fontSize: 13, color: 'var(--dr-blue)', fontWeight: 600, marginLeft: 'auto' }}>Open Cash Flow →</a>
      </div>
    </section>
  )
}
