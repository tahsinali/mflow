// Lot-expiry display helpers (frontend). Expiry is enforced server-side (expired stock is not
// drawable); these are purely for surfacing red = expired / amber = expiring-soon on stock pages.

export type ExpiryLevel = 'expired' | 'soon' | 'ok'

// Classify a lot's expiry against the org's expiring-soon window. Returns null when no expiry is set
// (legacy/unconfigured lots show "—", not a colour).
export function expiryLevel(expiresAt: string | null | undefined, warnDays: number, now: Date = new Date()): ExpiryLevel | null {
  if (!expiresAt) return null
  const t = new Date(expiresAt).getTime()
  if (isNaN(t)) return null
  const days = (t - now.getTime()) / 86_400_000
  if (days <= 0) return 'expired'
  if (days <= warnDays) return 'soon'
  return 'ok'
}

// Tailwind classes for an expiry pill by level.
export const EXPIRY_PILL: Record<ExpiryLevel, string> = {
  expired: 'bg-red-100 text-red-700 font-semibold',
  soon: 'bg-amber-100 text-amber-700',
  ok: 'bg-gray-100 text-gray-500',
}

// Short label for an expiry pill (e.g. "expired", "exp 2026-08-20").
export function expiryLabel(expiresAt: string | null | undefined, level: ExpiryLevel): string {
  const d = expiresAt ? String(expiresAt).slice(0, 10) : ''
  return level === 'expired' ? `expired ${d}`.trim() : `exp ${d}`.trim()
}
