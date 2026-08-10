import { test, expect, describe, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Organization from './models/Organization'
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

// ── Task 1: misLine round-trips through the admin category save ───────────────
describe('misLine on expense categories', () => {
  let orgId: string
  beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

  test('valid misLine persists; unknown coerces to excluded', async () => {
    const res = await as({ roles: ['plant_manager'], orgId, uid: 'pm' })
      .patch('/api/admin/scheduling-config')
      .send({ expenseCategories: [
        { key: 'rent', label: 'Rent', costType: 'overhead', misLine: 'rent_utilities', usableFor: ['expense'] },
        { key: 'weird', label: 'Weird', costType: 'overhead', misLine: 'not_a_line', usableFor: ['expense'] },
        { key: 'power', label: 'Power', costType: 'overhead', usableFor: ['expense'] }, // no misLine → excluded
      ] })
    expect(res.status).toBe(200)
    const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
    const byKey = Object.fromEntries(org.settings.expenseCategories.map((c: any) => [c.key, c.misLine]))
    expect(byKey.rent).toBe('rent_utilities')
    expect(byKey.weird).toBe('excluded')   // coerced
    expect(byKey.power).toBe('excluded')   // default
  })
})

// ── Task 3: labourByRole splits the wage bill by worker role ──────────────────
describe('labourByRole', () => {
  let orgId: string
  beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

  test('open month: active wages bucket by role, unknown uid → contract', async () => {
    const User = (await import('./models/User')).default
    const WorkerWage = (await import('./models/WorkerWage')).default
    const { labourByRole } = await import('./services/payroll')
    await User.create({ orgId, firebaseUid: 'u-mill', email: 'm@x', displayName: 'Miller', roles: ['miller'] })
    await User.create({ orgId, firebaseUid: 'u-qa', email: 'q@x', displayName: 'QA', roles: ['quality_manager'] })
    await User.create({ orgId, firebaseUid: 'u-boss', email: 'b@x', displayName: 'Boss', roles: ['ops_manager', 'packer'] })
    for (const [uid, w] of [['u-mill', 15000], ['u-qa', 30000], ['u-boss', 46000], ['u-ghost', 9000]] as [string, number][])
      await WorkerWage.create({ orgId, userId: uid, userName: uid, monthlyWage: w, effectiveMonth: '2026-08', createdBy: 'u' })

    const r = await labourByRole(orgId, '2026-08')
    expect(r.source).toBe('estimate')
    expect(r.contract).toBe(15000 + 9000)   // miller + ghost(unknown→contract)
    expect(r.supervisor_qa).toBe(30000)      // QA
    expect(r.management).toBe(46000)         // ops_manager wins over packer
  })
})

// ── Task 4: MisOverride persistence ───────────────────────────────────────────
describe('MisOverride', () => {
  let orgId: string
  beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

  test('sanitize drops unknown lines/channels/bad numbers; set then get round-trips + replaces', async () => {
    const { sanitizeOverrides, getOverrides, setOverrides } = await import('./services/misOverride')
    const clean = sanitizeOverrides({
      channel_margin: { G1: 60000, G2: '30000', bad: -5 },   // -5 dropped
      not_a_line: { G1: 10 },                                 // dropped
      raw_wastage: { G1: 45000 },
    })
    expect(clean).toEqual({ channel_margin: { G1: 60000, G2: 30000 }, raw_wastage: { G1: 45000 } })

    await setOverrides(orgId, '2026-08', clean, 'pm')
    expect(await getOverrides(orgId, '2026-08')).toEqual(clean)

    await setOverrides(orgId, '2026-08', { channel_margin: { G1: 99999 } }, 'pm')  // replaces
    expect(await getOverrides(orgId, '2026-08')).toEqual({ channel_margin: { G1: 99999 } })
  })
})
