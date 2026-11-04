// Recipes are entered as parts of 100 (Tahsin 2026-11-04: "putting things in decimals is worse"), e.g. 67 / 18 / 10 / 5.
// The server stores a fraction of 1 (what costing, stock draw and the blend task read) — converted only at the edge.
export const toParts = (fraction: number) => Math.round(fraction * 100 * 10000) / 10000
export const toFraction = (parts: number) => Math.round((parts / 100) * 1e8) / 1e8
/** Exactly 100 — to the rounding of a typed decimal. A recipe saves only at 100. */
export const isFull = (total: number) => Math.abs(total - 100) < 0.005
export const fmtParts = (n: number) => (Math.round(n * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })
/** "100 of 100", or how far off it is. */
export const totalText = (total: number) =>
  isFull(total) ? '100 of 100' : total < 100 ? `${fmtParts(total)} of 100 — ${fmtParts(100 - total)} to go` : `${fmtParts(total)} of 100 — ${fmtParts(total - 100)} over`
