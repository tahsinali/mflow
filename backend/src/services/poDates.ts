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
