import type { BadgeTone } from '../ui/Badge'

// Shared by the Dispatcher's Open POs view and the planner's "POs in the plan" (server: services/openPoBook).
export type PlannerState = 'due' | 'late_open' | 'late_expired' | 'undated' | 'shipped'
export interface OpenPoLine { clientSku: string; label: string | null; remainingUnits: number; remainingKg: number | null }
export interface OpenPo {
  draftId: string; poNumber: string; clientGstin: string; client: string; runLabel: string; runStatus: string
  receivedOn: string; target: string | null; expiry: string | null; poExpiry: string | null
  orderedUnits: number; shippedUnits: number; remainingUnits: number; remainingKg: number; unsizedUnits: number
  daysLate: number | null; planner: PlannerState; counted: boolean; lines: OpenPoLine[]
  poFileUrl?: string | null; poFileRemoved?: boolean   // the client's PO PDF (kept 30 days)
}

const day = (k: string | null) => k ? new Date(`${k}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—'

export function plannerBadge(r: Pick<OpenPo, 'planner' | 'expiry'>): { tone: BadgeTone; label: string; title: string } {
  switch (r.planner) {
    case 'due': return { tone: 'good', label: 'In plan', title: 'Due today or later — the planner plans it.' }
    case 'late_open': return { tone: 'warn', label: `In plan · late`, title: `Past our target, but its expiry (${day(r.expiry)}) has not passed — the planner still plans it.` }
    case 'late_expired': return { tone: 'neutral', label: 'Not in plan · expired', title: `Past target and past its expiry (${day(r.expiry)}) — the planner ignores it, but it is still open.` }
    case 'undated': return { tone: 'neutral', label: 'Not in plan · no date', title: 'No dispatch target — the planner ignores it until a date is set.' }
    case 'shipped': return { tone: 'neutral', label: 'Nothing left', title: 'Every ordered unit has shipped, but the PO is still open.' }
  }
}

