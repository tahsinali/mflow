// Date helpers shared by the PO upload route and the inbound-email automation. Extracted from
// routes/po.ts so services (inboundPo, inboundPoPromote) can reuse them WITHOUT importing the route
// file (which would create an import cycle). routes/po.ts re-exports parseDispatchTarget for the
// existing importers (fix-meg20-date.ts, test-dispatch-target-parse.ts).

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

// Dispatch target carries a real time-of-day (default 1:00 PM IST) so downstream signals don't treat
// a date-only value as midnight UTC. An offset-aware ISO parses as-is; a bare YYYY-MM-DD → 13:00 IST.
export function parseDispatchTarget(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d, 13, 0, 0) - IST_OFFSET_MS)
  }
  return new Date(s)
}

// Delivery today or tomorrow → rush (upstream stages will clamp via backward-scheduling). `now` is
// injectable for deterministic tests.
export function isRush(d: Date | null, now: Date = new Date()): boolean {
  if (!d) return false
  const today = new Date(now); today.setHours(0, 0, 0, 0)
  const tomorrow = new Date(today); tomorrow.setDate(tomorrow.getDate() + 1)
  const day = new Date(d); day.setHours(0, 0, 0, 0)
  return day.getTime() <= tomorrow.getTime()
}

// The IST calendar day (YYYY-MM-DD) a Date falls on — the grouping key for auto-ingested POs. Two POs
// from the same client whose delivery dates land on the same IST day are produced as one run.
export function dispatchDayKey(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)
}

// The actual scheduling date for an auto-ingested PO: one IST day before the PO's own printed
// expiry date, when the document shows one. Tahsin's explicit call — the raw "delivery date" field
// is not trustworthy across clients (FirstClub routinely prints it the same as the PO release date,
// which is not a real delivery commitment), but a PO's own expiry date is a genuine deadline. Falls
// back to the raw parsed dispatch date when the document carries no expiry date at all, so a PO
// with no expiry printed doesn't regress to "dateless".
const DAY_MS = 24 * 60 * 60 * 1000
export function dueDateFromParsed(dispatchDate: Date | null, expiryDate: Date | null): Date | null {
  if (expiryDate) return new Date(expiryDate.getTime() - DAY_MS)
  return dispatchDate
}

/**
 * Where the ship date goes when a client extends a PO (Tahsin 2026-11-06): later by as many days as the expiry moved, so
 * the gap between them stays the same. With no earlier expiry to measure from, the day before the new one. null = leave
 * it: there is no ship date yet, or the expiry did not move later (a shortened expiry is only reported).
 */
export function targetAfterExtension(target: Date | null, oldExpiry: Date | null, newExpiry: Date): Date | null {
  if (!target) return null
  if (!oldExpiry) {
    const dayBefore = new Date(newExpiry.getTime() - 24 * 60 * 60 * 1000)
    return dayBefore > target ? dayBefore : null
  }
  const moved = newExpiry.getTime() - oldExpiry.getTime()
  if (moved <= 0) return null
  // Never past the new expiry. A ship date already beyond it stays where it is.
  const next = Math.min(target.getTime() + moved, newExpiry.getTime())
  return next > target.getTime() ? new Date(next) : null
}

// An email moves a ship date with nobody checking, from a date an LLM read off a PDF, so a jump beyond this is reported
// for a person instead of applied.
export const MAX_AUTO_EXTENSION_DAYS = 60
