import { useState } from 'react'
import type { RiskSection, StockoutRow, ExceptionRow, IntermediateStockRow } from '../api'
import { RunwayBar } from '../components/RunwayBar'

// ── constants ─────────────────────────────────────────────────────────────────

type TabKey = 'grain' | 'repack' | 'additive' | 'packing'

const TABS: { key: TabKey; label: string }[] = [
  { key: 'grain',    label: 'Raw grain' },
  { key: 'repack',   label: 'Repack' },
  { key: 'additive', label: 'Additives' },
  { key: 'packing',  label: 'Packing' },
]

const TAB_CATEGORY_MAP: Record<TabKey, StockoutRow['category']> = {
  grain:    'grain',
  repack:   'repack',
  additive: 'additive',
  packing:  'packing',
}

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

// ── Badge (count) ─────────────────────────────────────────────────────────────

function Badge({ count }: { count: number }) {
  return (
    <span style={{
      fontSize:     '11px',
      background:   'var(--dr-track)',
      color:        'var(--dr-badgefg)',
      borderRadius: '999px',
      padding:      '2px 8px',
      fontWeight:   700,
    }}>
      {count}
    </span>
  )
}

// ── RunwayRow ─────────────────────────────────────────────────────────────────

function RunwayRow({ row }: { row: StockoutRow }) {
  const metaText = row.daysToBreach == null
    ? 'no breach in horizon'
    : `breaches in ${row.daysToBreach}d · lead ${row.leadTimeDays}d`

  // on-hand quantity for the bar hover — packing is counted in units, everything else in kg
  const unit = row.category === 'packing' ? 'units' : 'kg'
  const barTitle = `${Math.round(row.onHand).toLocaleString()} ${unit} on hand`

  return (
    <div className="dr-prodrow">
      {/* name + category sublabel */}
      <div>
        <span style={{ fontWeight: 600 }}>{row.name}</span>
        <small style={{
          display:    'block',
          color:      'var(--dr-muted)',
          fontWeight: 400,
          fontSize:   '11.5px',
        }}>
          {row.typeLabel}
        </small>
      </div>

      {/* runway bar */}
      <div className="dr-bar">
        <RunwayBar
          color={row.color}
          daysToBreach={row.daysToBreach}
          leadTimeDays={row.leadTimeDays}
          title={barTitle}
        />
      </div>

      {/* meta text */}
      <div className="dr-meta" style={{
        fontSize:   '12px',
        color:      'var(--dr-muted)',
        textAlign:  'right',
        lineHeight: 1.4,
      }}>
        {row.daysToBreach == null ? (
          metaText
        ) : (
          <>
            breaches <b style={{ color: 'var(--dr-ink)' }}>in {row.daysToBreach}d</b>{' '}
            · lead <b style={{ color: 'var(--dr-ink)' }}>{row.leadTimeDays}d</b>
            {row.triggerPo && (
              <>
                <br />
                {row.triggerPo}
              </>
            )}
          </>
        )}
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
            style={{
              display:   'flex',
              alignItems: 'center',
              gap:        '10px',
              padding:    '9px 0',
              borderTop:  i === 0 ? 'none' : '1px solid var(--dr-line)',
              fontSize:   '13.5px',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>
                {row.soCode} · {row.customer} · {row.product}
              </div>
              <div style={{ color: 'var(--dr-muted)', fontSize: '12.5px' }}>
                {row.detail}
              </div>
            </div>
          </div>
        ))
      )}
    </div>
  )
}

// ── RisksStockouts ────────────────────────────────────────────────────────────

export function RisksStockouts({ risks, intermediateStock }: { risks: RiskSection; intermediateStock: IntermediateStockRow[] }) {
  const [activeTab, setActiveTab] = useState<TabKey>('grain')

  // filtered rows for the active tab
  const categoryFilter = TAB_CATEGORY_MAP[activeTab]
  const filteredRows = risks.stockouts.filter(r => r.category === categoryFilter)

  // per-tab metadata: count + red dot presence
  function tabMeta(key: TabKey) {
    const cat = TAB_CATEGORY_MAP[key]
    const rows = risks.stockouts.filter(r => r.category === cat)
    return { count: rows.length, hasRed: rows.some(r => r.color === 'red') }
  }

  return (
    <section>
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
                style={{
                  display: 'grid', gridTemplateColumns: '1fr auto', alignItems: 'center',
                  gap: '10px', padding: '7px 0', borderBottom: '1px solid var(--dr-line)', fontSize: '13px',
                }}
              >
                <div>
                  <span style={{ fontWeight: 600 }}>{r.name}</span>
                </div>
                <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <b style={{ color: r.belowFloor ? 'var(--dr-red)' : 'var(--dr-ink)' }}>
                    {Math.round(r.onHandKg).toLocaleString()} kg
                  </b>
                  {r.floorKg > 0 && (
                    <small style={{ color: 'var(--dr-muted)', marginLeft: '6px' }}>
                      floor {Math.round(r.floorKg).toLocaleString()}
                    </small>
                  )}
                  {r.belowFloor && (
                    <span style={{
                      marginLeft: '8px', fontSize: '10.5px', fontWeight: 700,
                      color: 'var(--dr-red)', background: 'var(--dr-redbg)', borderRadius: '999px', padding: '1px 7px',
                    }}>
                      below floor
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Input runway card ───────────────────────────────────────────────── */}
      <div style={cardStyle}>
        <h3 style={h3Style}>Stockout Forecast · days to breach vs lead time to order</h3>

        {/* tab bar */}
        <div style={{
          display:      'flex',
          flexWrap:     'wrap',
          gap:          '4px',
          margin:       '2px 0 14px',
          borderBottom: '1px solid var(--dr-line)',
        }}>
          {TABS.map(tab => {
            const { count, hasRed } = tabMeta(tab.key)
            const isActive = activeTab === tab.key
            return (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                style={{
                  border:          'none',
                  background:      'none',
                  font:            'inherit',
                  fontSize:        '13px',
                  padding:         '8px 13px',
                  cursor:          'pointer',
                  color:           isActive ? 'var(--dr-ink)' : 'var(--dr-muted)',
                  fontWeight:      isActive ? 700 : 400,
                  borderBottom:    isActive ? '2px solid var(--dr-accent)' : '2px solid transparent',
                  display:         'inline-flex',
                  alignItems:      'center',
                  gap:             '7px',
                  marginBottom:    '-1px',
                }}
              >
                {tab.label}
                {/* count badge */}
                <span style={{
                  fontSize:     '11px',
                  background:   'var(--dr-track)',
                  color:        'var(--dr-badgefg)',
                  borderRadius: '999px',
                  padding:      '1px 7px',
                  fontWeight:   700,
                }}>
                  {count}
                </span>
                {/* red dot — only when any row in this tab is red */}
                {hasRed && (
                  <span style={{
                    width:        '8px',
                    height:       '8px',
                    borderRadius: '50%',
                    background:   'var(--dr-red)',
                    flexShrink:   0,
                  }} />
                )}
              </button>
            )
          })}
        </div>

        {/* runway rows */}
        {filteredRows.length === 0 ? (
          <p style={{ color: 'var(--dr-muted)', fontSize: '13px', margin: 0 }}>
            No items in this category.
          </p>
        ) : (
          filteredRows.map(row => (
            <RunwayRow key={row.inputId} row={row} />
          ))
        )}

        {/* footer */}
        <div style={{
          color:      'var(--dr-muted)',
          fontSize:   '12px',
          marginTop:  '8px',
          borderTop:  '1px solid var(--dr-line)',
          paddingTop: '10px',
        }}>
          Committed-demand basis. Red = runs out before you can reorder · Amber = still time · | = lead time.
        </div>
      </div>

      {/* ── Four exception cards ─────────────────────────────────────────────── */}
      <div style={{
        display:             'grid',
        // four across on wide screens; wrap to 2/1 columns on phones (min() avoids overflow)
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
        gap:                 '16px',
        marginTop:           '16px',
      }}>
        <ExceptionCard title="Not ready — due soon"      rows={risks.notReadySoon} />
        <ExceptionCard title="Overdue backlog"           rows={risks.overdueBacklog} />
        <ExceptionCard title="Produced, not dispatched"  rows={risks.producedNotDispatched} />
        <ExceptionCard title="Shortfall / expiring"      rows={risks.shortfallExpiring} />
      </div>
    </section>
  )
}
