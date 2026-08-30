// The nine stages of a product launch, ORDERED FOR DISPLAY ONLY.
//
// A launch deliberately has no `stage` field — see the design doc
// (docs/superpowers/specs/2026-08-30-product-launch-tracker-design.md). Launch work is genuinely
// parallel (artwork, lab tests and buyer sampling run at once), so any rule that collapses a
// checklist into one current stage lies: "earliest open item" pins a launch three columns back
// behind one stale checkbox, "furthest done item" shows green while a lab blocks the launch.
// Instead each ITEM carries a stage by definition and these are the columns of every launch's board.
//
// Two placements are deliberate: costing precedes packaging (commissioning artwork before the
// margin works is the expensive mistake), and compliance is its own stage (external turnaround
// nobody controls, and the item most likely to be forgotten and then block a launch by weeks).
export const LAUNCH_STAGES = [
  'concept', 'formulation', 'sourcing', 'costing', 'packaging',
  'compliance', 'listing', 'pilot', 'marketing', 'live',
] as const

export type LaunchStage = typeof LAUNCH_STAGES[number]

export const STAGE_LABELS: Record<LaunchStage, string> = {
  concept: 'Concept',
  formulation: 'Formulation',
  sourcing: 'Sourcing',
  costing: 'Costing',
  packaging: 'Packaging',
  compliance: 'Compliance',
  listing: 'Listing',
  pilot: 'Pilot',
  marketing: 'Marketing',
  live: 'Live',
}

export const LAUNCH_ITEM_STATUSES = ['open', 'done', 'blocked', 'na'] as const
export type LaunchItemStatus = typeof LAUNCH_ITEM_STATUSES[number]

export const LAUNCH_STATUSES = ['active', 'live', 'parked', 'killed'] as const
export type LaunchStatus = typeof LAUNCH_STATUSES[number]
