export interface LineOutcome { onTime: boolean; reason: 'late' | 'short' | 'expired' | null }

export function classifyLine(args: {
  qty: number
  dispatchedByDue: number
  finalDispatched: number
  poExpired: boolean
}): LineOutcome {
  if (args.dispatchedByDue >= args.qty) return { onTime: true, reason: null }
  if (args.poExpired) return { onTime: false, reason: 'expired' }
  if (args.finalDispatched >= args.qty) return { onTime: false, reason: 'late' }
  return { onTime: false, reason: 'short' }
}
