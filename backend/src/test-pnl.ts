import { test, expect, beforeEach } from 'vitest'
import { PNL_LINES, PNL_SUBTOTALS, MIS_LINE_KEYS, bucketForRoles } from './services/pnlLines'

// ── Task 2: taxonomy + role buckets ──────────────────────────────────────────
test('PNL_LINES has the expected 21 line keys in tier order', () => {
  const keys = PNL_LINES.map(l => l.key)
  expect(keys).toEqual([
    'raw_material', 'raw_wastage', 'packing', 'inward_logistics', 'contract_wages', 'electricity', 'channel_margin',
    'supervisor_qa', 'rent_utilities', 'repairs_maint', 'outward_logistics',
    'brand_building', 'marketplace_ads', 'free_samples', 'perf_marketing', 'management_salary', 'consulting', 'office_expenses', 'testing_analysis', 'sga_others',
  ])
  // tiers are contiguous cogs → opex → sga
  const tiers = PNL_LINES.map(l => l.tier)
  expect(tiers.indexOf('opex')).toBeGreaterThan(tiers.lastIndexOf('cogs'))
  expect(tiers.indexOf('sga')).toBeGreaterThan(tiers.lastIndexOf('opex'))
  expect(PNL_SUBTOTALS.map(s => s.key)).toEqual(['gross_profit', 'operating_profit', 'ebitda'])
})

test('manual lines are exactly the four no-source lines', () => {
  expect(PNL_LINES.filter(l => l.manual).map(l => l.key)).toEqual(['raw_wastage', 'channel_margin', 'free_samples', 'perf_marketing'])
})

test('MIS_LINE_KEYS covers every expense-fed line + management_salary + excluded, not manual/payroll-only/computed', () => {
  expect(MIS_LINE_KEYS).toContain('inward_logistics')
  expect(MIS_LINE_KEYS).toContain('management_salary') // salary category → directors
  expect(MIS_LINE_KEYS).toContain('excluded')
  expect(MIS_LINE_KEYS).not.toContain('raw_material')      // computed
  expect(MIS_LINE_KEYS).not.toContain('contract_wages')    // payroll-only
  expect(MIS_LINE_KEYS).not.toContain('raw_wastage')       // manual
})

test('bucketForRoles picks the most senior role', () => {
  expect(bucketForRoles(['miller'])).toBe('contract')
  expect(bucketForRoles(['packer', 'supervisor'])).toBe('supervisor_qa')  // senior wins
  expect(bucketForRoles(['quality_manager'])).toBe('supervisor_qa')
  expect(bucketForRoles(['siever', 'ops_manager'])).toBe('management')
  expect(bucketForRoles([])).toBe('contract')
  expect(bucketForRoles(undefined)).toBe('contract')
  expect(bucketForRoles(['unknown_role'])).toBe('contract')
})
