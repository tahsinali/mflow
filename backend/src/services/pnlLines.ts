// The canonical line taxonomy for the detailed MIS report (services/pnl.ts).
//
// A 3-tier contribution-margin waterfall:
//   CM1 (variable production contribution) = revenue + by-product − variable production costs
//   CM2 (channel contribution)             = CM1 − variable selling / channel costs
//   EBITDA                                 = CM2 − fixed operating overhead
//
// Each line draws its per-channel value from ONE of four source kinds (see `source`):
//   computed:raw     — raw-material ₹ from milling yield (reused from services/mis.ts machinery)
//   computed:packing — packing ₹ from the SKU's MaterialBom
//   staff:<bucket>   — wages/salary the bank paid in the month, by role bucket (services/staffPay.ts)
//   expense          — Σ Expense lines whose category.misLine === this line key
//   manual           — no system source; the value comes from a saved MisOverride (base 0)
//
// A `credit` line (By-product Sales) is INCOME, not a cost: its value ADDS to the running subtotal
// instead of subtracting. It's still entered/stored as a positive ₹ figure; the sign lives in the
// waterfall math (services/pnl.ts), never in the stored override.
//
// `management_salary` is special: it takes BOTH management staff pay from the bank AND any expense category
// mapped to it (never `salary` itself, which staffPay already counts).

export type PnlTier = 'cm1' | 'cm2' | 'overhead'
export type PayrollBucket = 'contract' | 'management'
export type PnlSource =
  | { kind: 'computed'; part: 'raw' | 'packing' }
  | { kind: 'staff'; bucket: PayrollBucket }
  | { kind: 'expense' }
  | { kind: 'manual' }
  | { kind: 'byproduct' }   // money in from by-product (choker) sales, from tagged bank statement lines

export interface PnlLineDef {
  key: string
  label: string
  tier: PnlTier
  source: PnlSource
  /** True when the line has no engine source — user fills it (Wastage, Channel Margin, …). */
  manual: boolean
  /** Income line: ADDS to the subtotal instead of subtracting (By-product Sales). */
  credit?: boolean
  /** An expense contribution IN ADDITION to `source` (only management_salary uses this). */
  extraExpense?: boolean
}

const L = (
  key: string, label: string, tier: PnlTier, source: PnlSource,
  extra?: { extraExpense?: boolean; credit?: boolean },
): PnlLineDef => ({
  key, label, tier, source,
  manual: source.kind === 'manual', credit: extra?.credit, extraExpense: extra?.extraExpense,
})

export const PNL_LINES: PnlLineDef[] = [
  // ── CM1 · variable production contribution ──
  L('by_product_sales',  'By-product Sales',          'cm1', { kind: 'byproduct' }, { credit: true }),
  L('raw_material',      'Raw Materials',             'cm1', { kind: 'computed', part: 'raw' }),
  L('packing',           'Packaging for FG',          'cm1', { kind: 'computed', part: 'packing' }),
  L('contract_wages',    'Contract Wages',            'cm1', { kind: 'staff', bucket: 'contract' }),
  // Ad-hoc / piece-rate contract labour paid as an EXPENSE (an outside miller, a porter) — someone
  // who never appears on the wage register, so payroll's `contract` bucket can't see them. Distinct
  // from contract_wages (payroll-fed) so the two stay separately auditable. Before this line existed,
  // such payments were logged under `wages` (misLine=excluded, to avoid double-counting payroll) and
  // therefore vanished from the P&L entirely — captured by neither pool.
  L('contract_labour',   'Contract Labour (ad-hoc)',  'cm1', { kind: 'expense' }),
  // Paying an outside manufacturer to make product for us (Tahsin 2026-11-03): an operating cost above CM1, its own
  // line so it is not lost inside labour. Fed by the 'Contract manufacturing' expense category.
  L('contract_mfg',      'Contract Manufacturing',    'cm1', { kind: 'expense' }),
  L('electricity',       'Electricity, Genset & Fuel', 'cm1', { kind: 'expense' }),
  L('inward_logistics',  'Logistics (Inward)',        'cm1', { kind: 'expense' }),
  // ── CM2 · variable selling / channel costs ──
  L('outward_logistics', 'Logistics (Outward)',       'cm2', { kind: 'expense' }),
  L('marketplace_ads',   'Marketplace Advertisement', 'cm2', { kind: 'expense' }),
  L('perf_marketing',    'Performance Marketing',     'cm2', { kind: 'manual' }),
  L('free_samples',      'Free Sample Distribution',  'cm2', { kind: 'manual' }),
  // ── Overhead · fixed operating cost (→ EBITDA) ──
  L('rent_utilities',    'Rent & Utilities',          'overhead', { kind: 'expense' }),
  L('repairs_maint',     'Repair & Maintenance',      'overhead', { kind: 'expense' }),
  L('brand_building',    'Brand Building',            'overhead', { kind: 'expense' }),
  L('management_salary', 'Salary (incl. directors)',  'overhead', { kind: 'staff', bucket: 'management' }, { extraExpense: true }),
  // Bought-in services that are not consulting (Tahsin 2026-11-05): its own line so Consulting stays advice only.
  L('services',          'Services',                  'overhead', { kind: 'expense' }),
  L('consulting',        'Consulting',                'overhead', { kind: 'expense' }),
  L('office_expenses',   'Office Expenses',           'overhead', { kind: 'expense' }),
  L('testing_analysis',  'Testing & Analysis',        'overhead', { kind: 'expense' }),
  L('subscriptions',     'Subscriptions',             'overhead', { kind: 'expense' }),   // software / services (Tahsin 2026-11-04; was in Others)
  L('sga_others',        'Others',                    'overhead', { kind: 'expense' }),
]

/** Subtotal rows, in display order relative to the tiers. */
export const PNL_SUBTOTALS = [
  { key: 'cm1',    label: 'CM1',    afterTier: 'cm1' as PnlTier },
  { key: 'cm2',    label: 'CM2',    afterTier: 'cm2' as PnlTier },
  { key: 'ebitda', label: 'EBITDA', afterTier: 'overhead' as PnlTier },
]

export const PNL_LINE_BY_KEY: Record<string, PnlLineDef> = Object.fromEntries(PNL_LINES.map(l => [l.key, l]))

/** The values a category's `misLine` may take: every expense-fed line, management_salary, + 'excluded'. */
export const MIS_LINE_KEYS: string[] = [
  ...PNL_LINES.filter(l => l.source.kind === 'expense' || l.extraExpense).map(l => l.key),
  'excluded',
]

/** Human labels for the misLine picker in System Admin. */
export const MIS_LINE_LABELS: Record<string, string> = {
  ...Object.fromEntries(PNL_LINES.map(l => [l.key, l.label])),
  excluded: 'Excluded from MIS',
}

// Role → staff line. A person's whole pay lands on ONE line: supervisors, QA and management on Salary (Tahsin
// 2026-12-30: supervisors and QA no longer have a line of their own), everyone else on Contract Wages. Any salaried
// role wins over floor roles, since supervisors also carry miller / siever / inventory permissions.
const BUCKET_BY_ROLE: Record<string, PayrollBucket> = {
  plant_manager: 'management', ops_manager: 'management', accountant: 'management', analyst: 'management',
  hr: 'management',
  supervisor: 'management', quality_manager: 'management',
  miller: 'contract', siever: 'contract', packer: 'contract', dispatcher: 'contract',
  inventory_manager: 'contract', housekeeping: 'contract',
}
/** 'management' if any role is a salaried one, else 'contract' (also for unknown / empty). */
export function bucketForRoles(roles: string[] | undefined | null): PayrollBucket {
  return (roles || []).some(r => BUCKET_BY_ROLE[r] === 'management') ? 'management' : 'contract'
}
