// Pure derivations for raw-material stock. Single source of truth = RawMaterialLedger.
// (Threshold status reuses evaluateStatus from ./materials — not duplicated here.)

export function computeOnHandByMaterial(deltas: { rawMaterialId: string; delta: number }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.rawMaterialId] = (out[d.rawMaterialId] ?? 0) + d.delta
  return out
}

export function computeRemainingByLot(deltas: { lotId: string; delta: number }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.lotId] = (out[d.lotId] ?? 0) + d.delta
  return out
}

// A QC hold parks the lot quarantined (no receipt ledger row until released); a pass opens it.
export function lotStatusFromQc(result: 'pass' | 'hold'): 'open' | 'quarantined' {
  return result === 'hold' ? 'quarantined' : 'open'
}
