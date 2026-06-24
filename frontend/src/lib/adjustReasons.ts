// The unified inventory-adjustment reasons (WS-4 #12) — mirrors backend/src/config/adjustReasons.ts.
// Used by every stock page's adjust control (intermediate, raw, packing, finished goods).
export const ADJUST_REASONS = [
  { key: 'found_stock', label: 'Found stock' },
  { key: 'lost_stock', label: 'Lost stock' },
  { key: 'data_correction', label: 'Data Correction' },
  { key: 'damaged', label: 'Damaged' },
  { key: 'qc_failed', label: 'QC Failed' },
] as const

export type AdjustReasonKey = (typeof ADJUST_REASONS)[number]['key']
