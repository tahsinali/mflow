// The canonical Profit & Loss line taxonomy for the detailed MIS report (services/pnl.ts).
//
// A 3-tier common-size P&L that mirrors MillStory's spreadsheet:
//   COGS  → Gross Profit = revenue − Σ COGS
//   OpEx  → Operating Profit = Gross Profit − Σ OpEx
//   SG&A  → EBITDA = Operating Profit − Σ SG&A
//
// Each line draws its per-channel value from ONE of four source kinds (see `source`):
//   computed:raw     — raw-material ₹ from milling yield (reused from services/mis.ts machinery)
//   computed:packing — packing ₹ from the SKU's MaterialBom
//   payroll:<bucket> — wage/salary pool for a role bucket (services/payroll.ts labourByRole)
//   expense          — Σ Expense lines whose category.misLine === this line key
//   manual           — no system source; the value comes from a saved MisOverride (base 0)
//
// `management_salary` is special: it takes BOTH payroll (management-role staff on the wage
// register) AND expense (the `salary` category, for directors paid outside payroll).

export type PnlTier = 'cogs' | 'opex' | 'sga'
export type PayrollBucket = 'contract' | 'supervisor_qa' | 'management'
export type PnlSource =
  | { kind: 'computed'; part: 'raw' | 'packing' }
  | { kind: 'payroll'; bucket: PayrollBucket }
  | { kind: 'expense' }
  | { kind: 'manual' }

export interface PnlLineDef {
  key: string
  label: string
  tier: PnlTier
  source: PnlSource
  /** True when the line has no engine source — user fills it (Wastage, Channel Margin, …). */
  manual: boolean
  /** A payroll bucket contribution IN ADDITION to `source` (only management_salary uses this). */
  extraExpense?: boolean
}

const L = (
  key: string, label: string, tier: PnlTier, source: PnlSource, extra?: { extraExpense?: boolean },
): PnlLineDef => ({ key, label, tier, source, manual: source.kind === 'manual', extraExpense: extra?.extraExpense })

export const PNL_LINES: PnlLineDef[] = [
  // ── COGS ──
  L('raw_material',      'Raw Materials',             'cogs', { kind: 'computed', part: 'raw' }),
  L('raw_wastage',       'Raw Material Wastage',      'cogs', { kind: 'manual' }),
  L('packing',           'Packaging for FG',          'cogs', { kind: 'computed', part: 'packing' }),
  L('inward_logistics',  'Logistics (Inward)',        'cogs', { kind: 'expense' }),
  L('contract_wages',    'Contract Wages',            'cogs', { kind: 'payroll', bucket: 'contract' }),
  L('electricity',       'Electric Bill',             'cogs', { kind: 'expense' }),
  L('channel_margin',    'Channel Margin',            'cogs', { kind: 'manual' }),
  // ── OpEx ──
  L('supervisor_qa',     'Supervisor / QA Salary',    'opex', { kind: 'payroll', bucket: 'supervisor_qa' }),
  L('rent_utilities',    'Rent & Utilities',          'opex', { kind: 'expense' }),
  L('repairs_maint',     'Repair & Maintenance',      'opex', { kind: 'expense' }),
  L('outward_logistics', 'Logistics (Outward)',       'opex', { kind: 'expense' }),
  // ── SG&A ──
  L('brand_building',    'Brand Building',            'sga',  { kind: 'expense' }),
  L('marketplace_ads',   'Marketplace Advertisement', 'sga',  { kind: 'expense' }),
  L('free_samples',      'Free Sample Distribution',  'sga',  { kind: 'manual' }),
  L('perf_marketing',    'Performance Marketing',     'sga',  { kind: 'manual' }),
  L('management_salary', 'Salary (incl. directors)',  'sga',  { kind: 'payroll', bucket: 'management' }, { extraExpense: true }),
  L('consulting',        'Consulting',                'sga',  { kind: 'expense' }),
  L('office_expenses',   'Office Expenses',           'sga',  { kind: 'expense' }),
  L('testing_analysis',  'Testing & Analysis',        'sga',  { kind: 'expense' }),
  L('sga_others',        'Others',                    'sga',  { kind: 'expense' }),
]

/** Subtotal rows, in display order relative to the tiers. */
export const PNL_SUBTOTALS = [
  { key: 'gross_profit',     label: 'Gross Profit',     afterTier: 'cogs' as PnlTier },
  { key: 'operating_profit', label: 'Operating Profit', afterTier: 'opex' as PnlTier },
  { key: 'ebitda',           label: 'EBITDA',           afterTier: 'sga' as PnlTier },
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
  excluded: 'Excluded from P&L',
}

// Role → payroll bucket. A person's whole wage lands in ONE bucket. Precedence is by FUNCTIONAL
// SPECIFICITY, not org hierarchy: at MillStory the `roles` array is an app-permission grant, and
// nearly everyone carries `ops_manager` for access. If "most senior wins", every functional
// supervisor/QA (who also holds ops_manager) is dragged into SG&A and OpEx shows ₹0. So a
// supervisor/quality_manager assignment — a specific job — WINS over the broadly-granted manager
// permissions. `plant_manager` is a true-director signal that real supervisors don't carry, so it
// still resolves to management.
const BUCKET_BY_ROLE: Record<string, PayrollBucket> = {
  plant_manager: 'management', ops_manager: 'management', accountant: 'management', analyst: 'management',
  supervisor: 'supervisor_qa', quality_manager: 'supervisor_qa',
  miller: 'contract', siever: 'contract', packer: 'contract', dispatcher: 'contract',
  inventory_manager: 'contract', housekeeping: 'contract', attendance_manager: 'contract',
}
// Checked in order: a functional supervisor/QA role wins over a manager permission; management wins
// over floor. (Purely COGS floor workers fall through to 'contract'.)
const PRECEDENCE: PayrollBucket[] = ['supervisor_qa', 'management', 'contract']

/** Resolve a set of roles to one bucket by functional precedence. Unknown/empty → 'contract'. */
export function bucketForRoles(roles: string[] | undefined | null): PayrollBucket {
  const buckets = new Set((roles || []).map(r => BUCKET_BY_ROLE[r]).filter(Boolean) as PayrollBucket[])
  for (const b of PRECEDENCE) if (buckets.has(b)) return b
  return 'contract'
}
