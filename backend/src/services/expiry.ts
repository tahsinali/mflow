// backend/src/services/expiry.ts
// Lot-expiry helpers shared across raw grain/additive lots (GrainLot) and intermediate flour (SubLot).
// Model: "expired = not available stock" — expired lots are filtered out of every draw pool so the
// existing hard gates 409 naturally. See specs/2026-07-29-lot-expiry.md.

// UTC date math so tz/DST never pushes an expiry across a day boundary.
export function addDays(from: Date, days: number): Date {
  const x = new Date(from)
  x.setUTCDate(x.getUTCDate() + days)
  return x
}

// A lot's best-before. A manually-entered printed date always wins; otherwise
// (production/receipt date + shelfLifeDays); else undefined (no expiry → always drawable).
export function computeExpiry(opts: { manual?: Date | null; from: Date; shelfLifeDays?: number | null }): Date | undefined {
  if (opts.manual instanceof Date && !isNaN(opts.manual.getTime())) return opts.manual
  const d = opts.shelfLifeDays
  if (d != null && Number.isFinite(d) && d > 0) return addDays(opts.from, d)
  return undefined
}

// Parse a user-entered best-before date from a request body. Accepts a 'yyyy-mm-dd' date-only string
// (anchored at UTC noon so tz/DST never shifts the day) or a full ISO datetime. Blank/invalid → undefined.
export function parseExpiryDate(raw: unknown): Date | undefined {
  if (raw == null || raw === '') return undefined
  const s = String(raw).trim()
  if (!s) return undefined
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T12:00:00.000Z` : s
  const d = new Date(iso)
  return isNaN(d.getTime()) ? undefined : d
}

// Mongo match fragment that keeps only lots that have NOT expired as of `now`:
// no expiry set (legacy/unconfigured) OR expiry strictly in the future. Spread into a find/$match.
export function notExpiredMatch(now: Date) {
  return { $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }] }
}

// In-memory mirror of notExpiredMatch for lots already loaded (lean docs). Expired = has an expiry
// date at/at-or-before now. No expiry set ⇒ never expired (drawable).
export function isExpired(expiresAt: Date | null | undefined, now: Date): boolean {
  if (expiresAt == null) return false
  const t = new Date(expiresAt).getTime()
  return !isNaN(t) && t <= now.getTime()
}
