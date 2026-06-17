export type LedgerDelta = { materialId: string; delta: number }
export type StockStatus = 'ok' | 'amber' | 'red' | 'out'

// On-hand per material = sum of signed ledger deltas. Single source of truth.
export function computeOnHand(deltas: LedgerDelta[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.materialId] = (out[d.materialId] ?? 0) + d.delta
  return out
}

// out at/below 0; red when <= redThreshold; amber when <= amberThreshold; else ok.
export function evaluateStatus(onHand: number, amber: number, red: number): StockStatus {
  if (onHand <= 0) return 'out'
  if (onHand <= red) return 'red'
  if (onHand <= amber) return 'amber'
  return 'ok'
}

export function severityForStatus(s: StockStatus): 'info' | 'warning' | 'critical' | null {
  if (s === 'amber') return 'info'
  if (s === 'red') return 'warning'
  if (s === 'out') return 'critical'
  return null
}

export type BomLine = { materialId: string; qty: number; isDefault: boolean }

export function defaultLines(lines: BomLine[]): BomLine[] {
  return lines.filter(l => l.isDefault)
}

// Negative ledger deltas for what the packer actually used on `units` packed.
export function consumptionDeltas(
  picked: { materialId: string; qtyPerUnit: number }[], units: number,
): LedgerDelta[] {
  return picked.map(p => ({ materialId: p.materialId, delta: -Math.round(p.qtyPerUnit * units) }))
}
