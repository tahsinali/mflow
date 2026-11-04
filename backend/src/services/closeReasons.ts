// Why a client PO was closed (Tahsin 2026-11-04). One Close action everywhere — Dispatcher's Open POs, the planner's
// Incoming demand and Progress — with one fixed list. "Will not fulfill" (our call: no stock, capacity, price) used
// to be a planner-only flag that left the PO open; it is now a close reason. "Shipped short — balance not needed" was
// dropped: the shipped % already shows on every PO, so the reason is whichever of these explains the unshipped part.
// The PO's closeNote keeps the human text ("<label>" or "<label> — <note>"); reasonCode is the fixed code for reports.
export const CLOSE_REASONS = [
  { code: 'fully_shipped', label: 'Fully shipped' },
  { code: 'partially_fulfilled', label: 'Partially fulfilled' },   // shipped part, the rest is not coming (Tahsin 2026-11-04)
  { code: 'client_cancelled', label: 'Client cancelled' },
  { code: 'will_not_fulfill', label: 'Will not fulfill' },
  { code: 'po_expired', label: 'PO expired' },
  { code: 'duplicate', label: 'Duplicate / entered by mistake' },
] as const
export type CloseReasonCode = typeof CLOSE_REASONS[number]['code']
export const CLOSE_REASON_CODES = CLOSE_REASONS.map(r => r.code) as CloseReasonCode[]
export const CLOSE_REASON_LABELS = CLOSE_REASONS.map(r => r.label) as string[]

const startsWithLabel = (s: string, label: string) => s === label || s.startsWith(`${label} — `)

/** A person's close reason must start with one of the fixed labels (an optional " — note" may follow). */
export const isPickableReason = (reason: string): boolean => CLOSE_REASONS.some(r => startsWithLabel(reason.trim(), r.label))

/** The fixed code behind a closeNote. Legacy notes: the expiry sweep's and the 18 Oct age bulk-close read as
 *  po_expired; anything else unrecognised is null; the retired "Shipped short — balance not needed" reads as partially_fulfilled. */
export function closeReasonCodeOf(note: string | null | undefined): CloseReasonCode | null {
  const s = String(note ?? '').trim()
  if (!s) return null
  for (const r of CLOSE_REASONS) if (startsWithLabel(s, r.label)) return r.code
  if (/^closed automatically: po expired/i.test(s) || /^bulk close/i.test(s)) return 'po_expired'
  if (/^shipped short/i.test(s)) return 'partially_fulfilled'   // the retired "Shipped short — balance not needed"
  return null
}
