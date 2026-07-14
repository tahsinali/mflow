import { computeCoverage } from './stockoutForecastDb'

// A coverage shortfall isn't an event — it's a standing condition that should clear the moment stock is
// received or the PO ships. So we compute these flags LIVE (rather than persisting a SystemFlag that
// would go stale) and merge them into the Live Alarms feed. They carry `derived: true` so the board
// renders them read-only (no acknowledge/resolve — you fix them by fixing stock, not by dismissing).
export interface DerivedFlag {
  _id: string
  type: string
  severity: 'info' | 'warning' | 'critical'
  audience: string[]
  message: string
  source: string
  payload: Record<string, unknown>
  status: 'open'
  createdAt: string
  derived: true
}

const COVERAGE_AUDIENCE = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']

// One critical flag per PO that can't be filled from current stock, soonest-dispatch first.
export async function computeCoverageFlags(orgId: string, now: Date): Promise<DerivedFlag[]> {
  const coverage = await computeCoverage(orgId, now)
  const iso = now.toISOString()
  return coverage.pos
    .filter(p => !p.fulfillable)
    .map(p => {
      const top = p.shortLines[0]
      const more = p.shortLines.length - 1
      const shortDesc = top
        ? `short ${Math.round(top.shortfall).toLocaleString()} ${top.name}${top.typeLabel ? ` (${top.typeLabel})` : ''}${more > 0 ? ` +${more} more` : ''}`
        : 'short on materials'
      return {
        _id: `coverage:${p.poNumber}`,
        type: 'po_uncoverable',
        severity: 'critical' as const,
        audience: COVERAGE_AUDIENCE,
        message: `${p.poNumber} can't be filled from stock — ${shortDesc}`,
        source: 'coverage',
        payload: { poNumber: p.poNumber, dueDate: p.dueDate, shortLines: p.shortLines },
        status: 'open' as const,
        createdAt: iso,
        derived: true as const,
      }
    })
}
