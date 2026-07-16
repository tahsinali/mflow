import { useState } from 'react'
import type { RiskSection, CoverageMaterialRow, CoveragePoRow, ExceptionRow, IntermediateStockRow } from '../api'
import { CoverageBar } from '../components/RunwayBar'

// ── constants ─────────────────────────────────────────────────────────────────

type TabKey = 'grain' | 'repack' | 'additive' | 'packing'

const TABS: { key: TabKey; label: string }[] = [
  { key: 'grain',    label: 'Raw grain' },
  { key: 'repack',   label: 'Repack' },
  { key: 'additive', label: 'Additives' },
  { key: 'packing',  label: 'Packing' },
]

const fmtDate = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''
const num = (n: number) => Math.round(n).toLocaleString()

// ── shared style helpers ──────────────────────────────────────────────────────

const cardStyle: React.CSSProperties = {
  background:   'var(--dr-card)',
  border:       '1px solid var(--dr-line)',
  borderRadius: '14px',
  padding:      '16px 18px',
}

const h3Style: React.CSSProperties = {
  margin:        '0 0 12px',
  fontSize:      '13px',
  textTransform: 'uppercase',
  letterSpacing: '0.4px',
  color:         'var(--dr-muted)',
  display:       'flex',
  alignItems:    'center',
  gap:           '8px',
}

function Badge({ count }: { count: number }) {
  return (
    <span style={{ fontSize: '11px', background: 'var(--dr-track)', color: 'var(--dr-badgefg)', borderRadius: '999px', padding: '2px 8px', fontWeight: 700 }}>
      {count}
    </span>
  )
}

// ── Can't-fulfil-from-stock card (the headline warning) ─────────────────────────

function UncoverablePosCard({ pos }: { pos: CoveragePoRow[] }) {
  return (
    <div style={{ ...cardStyle, marginBottom: '16px', borderColor: pos.length ? 'var(--dr-red)' : 'var(--dr-line)' }}>
      <h3 style={h3Style}>
        Can't fulfil from stock <Badge count={pos.length} />
      </h3>
      {pos.length === 0 ? (
        <p style={{ color: 'var(--dr-muted)', fontSize: '13px', margin: 0 }}>✓ Every open order is covered by current stock.</p>
      ) : (
        pos.map((po, i) => (
          <div key={po.poNumber} style={{ padding: '10px 0', borderTop: i === 0 ? 'none' : '1px solid var(--dr-line)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', alignItems: 'baseline' }}>
              <span style={{ fontWeight: 700, color: 'var(--dr-red)' }}>{po.poNumber}</span>
              <small style={{ color: 'var(--dr-muted)', whiteSpace: 'nowrap' }}>dispatch {fmtDate(po.dueDate)}</small>
            </div>
            {po.shortLines.map(l => (
              <div key={l.inputId} style={{ fontSize: '13px', color: 'var(--dr-ink)', marginTop: '3px' }}>
                short <b>{num(l.shortfall)}</b> {l.name}
                {l.typeLabel && <span style={{ color: 'var(--dr-muted)' }}> · {l.typeLabel}</span>}
                <span style={{ color: 'var(--dr-muted)' }}> (needs {num(l.required)})</span>
              </div>
            ))}
          </div>
        ))
      )}
    </div>
  )
}

// ── per-material coverage row ───────────────────────────────────────────────────

function CoverageRow({ row }: { row: CoverageMaterialRow }) {
  const unit = row.category === 'packing' ? 'units' : 'kg'
  const barTitle = `${num(row.onHand)} ${unit} on hand${row.committed > 0 ? ` · needs ${num(row.committed)}` : ''}`

  let meta: React.ReactNode
  if (row.status === 'short') {
    meta = (
      <>
        short <b style={{ color: 'var(--dr-red)' }}>{num(row.shortfall)} {unit}</b>{' '}
        · {num(row.onHand)} of {num(row.committed)}
        {row.shortedPos.length > 0 && <><br />{row.shortedPos.join(', ')}</>}
      </>
    )
  } else if (row.status === 'below_floor') {
    meta = <>covered · leaves <b style={{ color: 'var(--dr-ink)' }}>{num(row.onHand - row.committed)} {unit}</b> · below floor {num(row.floor)}</>
  } else {
    meta = row.committed > 0 ? <>covered · {num(row.onHand)} of {num(row.committed)} {unit}</> : <>{num(row.onHand)} {unit} · no open demand</>
  }

  // Supply already ordered (placed material POs not yet received) — shown as a blue note + a striped
  // bar segment, so "short but a PO is on the way" is obvious.
  const onOrder = row.onOrder ?? 0
  const onOrderNote = onOrder > 0 ? (
    <div style={{ color: '#2563eb', fontSize: '11.5px', marginTop: 2 }}>
      📦 on order: <b>{num(onOrder)} {unit}</b>{row.onOrderPos && row.onOrderPos.length > 0 ? <> · {row.onOrderPos.join(', ')}</> : null}
    </div>
  ) : null

  return (
    <div className="dr-prodrow">
      <div>
        <span style={{ fontWeight: 600 }}>{row.name}</span>
        <small style={{ display: 'block', color: 'var(--dr-muted)', fontWeight: 400, fontSize: '11.5px' }}>{row.typeLabel}</small>
      </div>
      <div className="dr-bar">
        <CoverageBar status={row.status} onHand={row.onHand} committed={row.committed} onOrder={onOrder} title={barTitle} />
      </div>
      <div className="dr-meta" style={{ fontSize: '12px', color: 'var(--dr-muted)', textAlign: 'right', lineHeight: 1.4 }}>
        {meta}
        {onOrderNote}
      </div>
    </div>
  )
}

// ── ExceptionCard ─────────────────────────────────────────────────────────────

function ExceptionCard({ title, rows }: { title: string; rows: ExceptionRow[] }) {
  return (
    <div style={cardStyle}>
      <h3 style={h3Style}>
        {title} <Badge count={rows.length} />
      </h3>
      {rows.length === 0 ? (
        <p style={{ color: 'var(--dr-muted)', fontSize: '13px', margin: 0 }}>none</p>
      ) : (
        rows.map((row, i) => (
          <div
            key={`${row.soCode}-${row.product}-${i}`}
            style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '9px 0', borderTop: i === 0 ? 'none' : '1px solid var(--dr-line)', fontSize: '13.5px' }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{row.soCode} · {row.customer} · {row.product}</div>
              <div style={{ color: 'var(--dr-muted)', fontSize: '12.5px' }}>{row.detail}</div>
            </div>
          </div>
        ))
      )}
    </div>
  )
}

// ── RisksStockouts ────────────────────────────────────────────────────────────

export function RisksStockouts({ risks, intermediateStock }: { risks: RiskSection; intermediateStock: IntermediateStockRow[] }) {
  const [activeTab, setActiveTab] = useState<TabKey>('packing')

  const filteredRows = risks.coverage.filter(r => r.category === activeTab)

  function tabMeta(key: TabKey) {
    const rows = risks.coverage.filter(r => r.category === key)
    return { count: rows.length, hasShort: rows.some(r => r.status === 'short') }
  }

  return (
    <section>
      {/* ── Headline: POs you can't fulfil from stock ─────────────────────────── */}
      <UncoverablePosCard pos={risks.uncoverablePos} />

      {/* ── Intermediate goods stock levels (levels only, no forecast) ────────── */}
      <div style={{ ...cardStyle, marginBottom: '16px' }}>
        <h3 style={h3Style}>Intermediate Goods · milled flour in stock</h3>
        {intermediateStock.length === 0 ? (
          <p style={{ color: 'var(--dr-muted)', fontSize: '13px', margin: 0 }}>No intermediate flour in stock.</p>
        ) : (
          <div>
            {intermediateStock.map(r => (
              <div
                key={r.productKey}
                style={{ display: 'grid', gridTemplateColumns: '1fr auto', alignItems: 'center', gap: '10px', padding: '7px 0', borderBottom: '1px solid var(--dr-line)', fontSize: '13px' }}
              >
                <div><span style={{ fontWeight: 600 }}>{r.name}</span></div>
                <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <b style={{ color: r.belowFloor ? 'var(--dr-red)' : 'var(--dr-ink)' }}>{num(r.onHandKg)} kg</b>
                  {r.floorKg > 0 && <small style={{ color: 'var(--dr-muted)', marginLeft: '6px' }}>floor {num(r.floorKg)}</small>}
                  {r.belowFloor && (
                    <span style={{ marginLeft: '8px', fontSize: '10.5px', fontWeight: 700, color: 'var(--dr-red)', background: 'var(--dr-redbg)', borderRadius: '999px', padding: '1px 7px' }}>
                      below floor
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Material coverage card ──────────────────────────────────────────── */}
      <div style={cardStyle}>
        <h3 style={h3Style}>Material Coverage · stock vs firm open-order demand</h3>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', margin: '2px 0 14px', borderBottom: '1px solid var(--dr-line)' }}>
          {TABS.map(tab => {
            const { count, hasShort } = tabMeta(tab.key)
            const isActive = activeTab === tab.key
            return (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                style={{
                  border: 'none', background: 'none', font: 'inherit', fontSize: '13px', padding: '8px 13px', cursor: 'pointer',
                  color: isActive ? 'var(--dr-ink)' : 'var(--dr-muted)', fontWeight: isActive ? 700 : 400,
                  borderBottom: isActive ? '2px solid var(--dr-accent)' : '2px solid transparent',
                  display: 'inline-flex', alignItems: 'center', gap: '7px', marginBottom: '-1px',
                }}
              >
                {tab.label}
                <span style={{ fontSize: '11px', background: 'var(--dr-track)', color: 'var(--dr-badgefg)', borderRadius: '999px', padding: '1px 7px', fontWeight: 700 }}>
                  {count}
                </span>
                {hasShort && <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--dr-red)', flexShrink: 0 }} />}
              </button>
            )
          })}
        </div>

        {filteredRows.length === 0 ? (
          <p style={{ color: 'var(--dr-muted)', fontSize: '13px', margin: 0 }}>No items in this category.</p>
        ) : (
          filteredRows.map(row => <CoverageRow key={row.inputId} row={row} />)
        )}

        <div style={{ color: 'var(--dr-muted)', fontSize: '12px', marginTop: '8px', borderTop: '1px solid var(--dr-line)', paddingTop: '10px' }}>
          Firm open orders only, served earliest-dispatch first. Red = can't fill booked orders · Amber = fills them but drops below floor.
        </div>
      </div>

      {/* ── Four exception cards ─────────────────────────────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '16px', marginTop: '16px' }}>
        <ExceptionCard title="Not ready — due soon"      rows={risks.notReadySoon} />
        <ExceptionCard title="Overdue backlog"           rows={risks.overdueBacklog} />
        <ExceptionCard title="Produced, not dispatched"  rows={risks.producedNotDispatched} />
        <ExceptionCard title="Shortfall / expiring"      rows={risks.shortfallExpiring} />
      </div>
    </section>
  )
}
