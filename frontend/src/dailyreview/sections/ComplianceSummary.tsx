import type { ComplianceTile } from '../api'
import { useAuth } from '../../auth/AuthContext'

// Standup tile — present for every role (unlike Cash, this is NOT value-gated; compliance isn't ₹).
// Shows nothing when everything is clean: a permanently-present "0 problems" panel trains people to
// skip past it, so the whole section is absent rather than rendering a green zero-row.

// Mirrors nav/navItems.ts COMPLIANCE_MGR — Daily Review itself is visible to `analyst` too (it is
// NOT value-gated), but /compliance/dashboard is managerial-only, so the click-through must not be
// offered to someone who would just 403 on it.
const COMPLIANCE_MGR = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']

const cardStyle: React.CSSProperties = {
  background: 'var(--dr-card)', border: '1px solid var(--dr-line)', borderRadius: '14px', padding: '16px 18px',
}
const h3Style: React.CSSProperties = {
  margin: '0 0 12px', fontSize: '13px', textTransform: 'uppercase', letterSpacing: '0.4px',
  color: 'var(--dr-muted)', display: 'flex', alignItems: 'center', gap: '8px',
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'red' | 'amber' }) {
  const color = tone === 'red' ? 'var(--dr-red)' : tone === 'amber' ? 'var(--dr-amber)' : 'var(--dr-ink)'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 11, color: 'var(--dr-muted)', textTransform: 'uppercase', letterSpacing: '0.3px' }}>{label}</span>
      <span style={{ fontSize: 20, fontWeight: 700, color }}>{value}</span>
    </div>
  )
}

export function ComplianceSummary({ compliance }: { compliance?: ComplianceTile }) {
  const { user } = useAuth()
  const canOpenDashboard = (user?.roles ?? []).some(r => COMPLIANCE_MGR.includes(r))
  if (!compliance) return null
  const { notDone, awaiting, awaitingStale, failed, incidents } = compliance
  if (notDone === 0 && awaiting === 0 && failed === 0 && incidents === 0) return null

  return (
    <section style={cardStyle}>
      <h3 style={h3Style}>🛡 Compliance · last 24h</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 16 }}>
        <Stat label="Not done" value={notDone} tone={notDone > 0 ? 'red' : undefined} />
        <Stat label="Awaiting verify" value={awaiting} tone={awaiting > 0 ? 'amber' : undefined} />
        <Stat label="Failed" value={failed} tone={failed > 0 ? 'red' : undefined} />
        <Stat label="Incidents" value={incidents} tone={incidents > 0 ? 'amber' : undefined} />
      </div>
      {awaitingStale > 0 && (
        <div style={{ marginTop: 14, fontSize: 12, color: 'var(--dr-amber)' }}>
          {awaitingStale} sign-off{awaitingStale > 1 ? 's have' : ' has'} been waiting over 24 hours.
        </div>
      )}
      {canOpenDashboard && (
        <div style={{ marginTop: 14, display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
          <a href="/compliance/dashboard" style={{ fontSize: 13, color: 'var(--dr-blue)', fontWeight: 600, marginLeft: 'auto' }}>Open Compliance →</a>
        </div>
      )}
    </section>
  )
}
