// Canonical FEFO (first-expiry-first-out) ordering, shared by the live draw path and the stock
// split so they can never drift. Ascending: soonest best-before first; a lot with NO best-before
// (null/undefined expiresAt) sorts LAST (Infinity) — it keeps longest, so perishable moves first.
// createdAt then _id are stable tiebreakers.
export interface FefoLot { _id: unknown; expiresAt?: Date | null; createdAt: Date }

export function fefoKey(lot: FefoLot): [number, number, string] {
  return [
    lot.expiresAt ? new Date(lot.expiresAt).getTime() : Infinity,
    new Date(lot.createdAt).getTime(),
    String(lot._id),
  ]
}

export function byFefoKey(a: FefoLot, b: FefoLot): number {
  const ka = fefoKey(a), kb = fefoKey(b)
  return ka[0] - kb[0] || ka[1] - kb[1] || (ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0)
}
