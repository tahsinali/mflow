import { receiptOverRuns } from './materials'

// A receive is idempotent per client token: if this PO already carries a receipt with the same
// non-empty token, the receive was already applied (double-click / network retry) and must be a no-op.
export function alreadyApplied(po: { get: (k: string) => any }, token: string | undefined): boolean {
  if (!token) return false
  const receipts = (po.get('receipts') as { receiptToken?: string }[] | undefined) ?? []
  return receipts.some(r => r.receiptToken && r.receiptToken === token)
}

// Soft over-receipt gate: the indices that would exceed qtyOrdered, unless the caller has explicitly
// confirmed the over-ship (then none block). Distinct from the token no-op — this catches a genuine
// re-open + re-receive of an already-fulfilled line with a human decision, not a silent double-log.
export function overReceiptBlocked(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
  confirm: boolean,
): number[] {
  if (confirm) return []
  return receiptOverRuns(lines, received)
}

export function parseReceiptToken(body: any): string | undefined {
  const t = typeof body?.receiptToken === 'string' ? body.receiptToken.trim().slice(0, 80) : ''
  return t || undefined
}
