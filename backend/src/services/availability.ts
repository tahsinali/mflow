// Single source of truth for on-hand-vs-required across raw grain, intermediate flour, and packing
// materials. Pure helpers (below) are unit-tested without a DB; the async orchestrators (Task 3)
// compose them with the existing on-hand derivations.

// Grain needed to yield `flourTargetKg`, markup form: add the loss fraction (1 − yield) as markup.
// 0.92 yield → ×1.08 → 1000 kg flour needs 1080 kg grain.
export function requiredGrainKg(flourTargetKg: number, yieldPct: number): number {
  const loss = 1 - yieldPct
  return flourTargetKg * (1 + loss)
}

// Flour (kg) a packing job consumes: units × packSize.
export function requiredFlourKg(targetUnits: number, packSizeGrams: number): number {
  return (targetUnits * packSizeGrams) / 1000
}

// Max whole units producible right now: floor(onHand / perUnit) per input, min across inputs.
// Empty input list or any zero-stock binding input → 0.
export function capacityUnits(reqs: { onHand: number; perUnit: number }[]): number {
  if (!reqs.length) return 0
  return Math.min(...reqs.map(r => (r.perUnit > 0 ? Math.floor(r.onHand / r.perUnit) : 0)))
}
