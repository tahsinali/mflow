// Every SystemFlag type, classified. `SystemFlag.type` is a free string with no enum, so anyone can
// emit a new one from anywhere — which is exactly why external surfaces must resolve flags through an
// ALLOWLIST rather than a blocklist. An unregistered type is internal and operational.
//
// A blocklist would leak the first time someone adds `emitFlag({type:'vendor_dispute', message:
// 'Vendor X shorted us 200kg, disputed'})` for an internal alarm and forgets a customer-facing
// projection exists. The failure mode here is "we forgot to show something", which is recoverable.

export type FlagClass = 'quality' | 'operations'
export interface FlagTaxonomyEntry { class: FlagClass; external: boolean }

export const UNCLASSIFIED_DEFAULT: FlagTaxonomyEntry = { class: 'operations', external: false }

export const FLAG_TAXONOMY: Record<string, FlagTaxonomyEntry> = {
  // Quality — the customer may see these, and how they resolved.
  qc_hold: { class: 'quality', external: true },
  compliance_fail: { class: 'quality', external: true },
  traceability_gap: { class: 'quality', external: true },
  external_lab_lapsed: { class: 'quality', external: true },
  qc_not_tested_digest: { class: 'quality', external: false },   // internal integrity signal

  // Operations — never leaves the org.
  dispatch_overdue: UNCLASSIFIED_DEFAULT,
  stock_discrepancy: UNCLASSIFIED_DEFAULT,
  completion_variance: UNCLASSIFIED_DEFAULT,
  fg_dispatch_no_stock: UNCLASSIFIED_DEFAULT,
  low_stock: UNCLASSIFIED_DEFAULT,
  rush_po: UNCLASSIFIED_DEFAULT,
  new_sku: UNCLASSIFIED_DEFAULT,
  needs_config: UNCLASSIFIED_DEFAULT,
  untrusted_date: UNCLASSIFIED_DEFAULT,
  declared_empty: UNCLASSIFIED_DEFAULT,
  coverage_breach: UNCLASSIFIED_DEFAULT,
  po_uncoverable: UNCLASSIFIED_DEFAULT,
  quality_approval: { class: 'quality', external: false },
}

export const flagInfo = (type: string): FlagTaxonomyEntry => FLAG_TAXONOMY[type] ?? UNCLASSIFIED_DEFAULT
export const isQualityFlag = (type: string): boolean => flagInfo(type).class === 'quality'
/** The ONLY gate for putting a flag in front of a customer. Unregistered types are never external. */
export const isExternalFlag = (type: string): boolean => flagInfo(type).external
