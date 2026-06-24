// The unified inventory-adjustment reason set (WS-4 #12) — shared across all stock types
// (intermediate goods, raw materials, packing materials, finished goods). A manual signed-delta
// stock correction must carry exactly one of these.
export const ADJUST_REASONS = ['found_stock', 'lost_stock', 'data_correction', 'damaged', 'qc_failed'] as const
export type AdjustReason = (typeof ADJUST_REASONS)[number]
export const ADJUST_REASON_SET: ReadonlySet<string> = new Set(ADJUST_REASONS)
export const ADJUST_REASON_LABELS: Record<AdjustReason, string> = {
  found_stock: 'Found stock',
  lost_stock: 'Lost stock',
  data_correction: 'Data Correction',
  damaged: 'Damaged',
  qc_failed: 'QC Failed',
}
