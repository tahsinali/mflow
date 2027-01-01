import { test, expect, describe, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Organization from './models/Organization'
import { PNL_LINES, PNL_SUBTOTALS, MIS_LINE_KEYS, bucketForRoles } from './services/pnlLines'
import { monthElapsed } from './services/misMonth'

// ── wage pro-rating: fraction of an IST month elapsed as of `now` ─────────────
test('monthElapsed pro-rates the current month and returns full for past/future', () => {
  // 2026-08 has 31 days. Aug 12 10:00 IST = Aug 12 04:30 UTC → 12 days in (inclusive).
  const mid = monthElapsed('2026-08', new Date('2026-08-12T04:30:00Z'))
  expect(mid).toEqual({ day: 12, days: 31, fraction: 12 / 31 })
  // First IST day (Aug 1 00:30 IST = Jul 31 19:00 UTC) → day 1.
  expect(monthElapsed('2026-08', new Date('2026-07-31T19:00:00Z')).day).toBe(1)
  // Last day → full month.
  expect(monthElapsed('2026-08', new Date('2026-08-31T12:00:00Z'))).toEqual({ day: 31, days: 31, fraction: 1 })
  // A fully-past month → fraction 1 (a still-open past month shows the whole estimate, not pro-rated).
  expect(monthElapsed('2026-07', new Date('2026-08-12T04:30:00Z'))).toEqual({ day: 31, days: 31, fraction: 1 })
  // A future month → 0.
  expect(monthElapsed('2026-09', new Date('2026-08-12T04:30:00Z'))).toEqual({ day: 0, days: 30, fraction: 0 })
  // February 2026 (28 days) mid-month.
  expect(monthElapsed('2026-02', new Date('2026-02-15T06:00:00Z'))).toEqual({ day: 15, days: 28, fraction: 15 / 28 })
})

// ── Task 2: taxonomy + role buckets ──────────────────────────────────────────
test('PNL_LINES has the expected 21 line keys in tier order', () => {
  const keys = PNL_LINES.map(l => l.key)
  expect(keys).toEqual([
    'raw_material', 'packing', 'contract_wages', 'contract_labour', 'contract_mfg', 'electricity', 'inward_logistics',
    'outward_logistics', 'marketplace_ads', 'perf_marketing', 'free_samples',
    'rent_utilities', 'repairs_maint', 'brand_building', 'management_salary', 'services', 'consulting', 'office_expenses', 'testing_analysis', 'subscriptions', 'sga_others',
  ])
  // tiers are contiguous cm1 → cm2 → overhead
  const tiers = PNL_LINES.map(l => l.tier)
  expect(tiers.indexOf('cm2')).toBeGreaterThan(tiers.lastIndexOf('cm1'))
  expect(tiers.indexOf('overhead')).toBeGreaterThan(tiers.lastIndexOf('cm2'))
  expect(PNL_SUBTOTALS.map(s => s.key)).toEqual(['cm1', 'cm2', 'ebitda'])
})

test('manual lines are exactly the two no-source lines', () => {
  expect(PNL_LINES.filter(l => l.manual).map(l => l.key)).toEqual(['perf_marketing', 'free_samples'])
})

test('MIS_LINE_KEYS covers every expense-fed line + management_salary + excluded, not manual/payroll-only/computed', () => {
  expect(MIS_LINE_KEYS).toContain('inward_logistics')
  expect(MIS_LINE_KEYS).toContain('management_salary') // salary category → directors
  expect(MIS_LINE_KEYS).toContain('excluded')
  expect(MIS_LINE_KEYS).not.toContain('raw_material')      // computed
  expect(MIS_LINE_KEYS).not.toContain('contract_wages')    // payroll-only
  expect(MIS_LINE_KEYS).not.toContain('perf_marketing')    // manual
})

test('bucketForRoles resolves by salaried vs floor', () => {
  expect(bucketForRoles(['miller'])).toBe('contract')
  expect(bucketForRoles(['packer', 'supervisor'])).toBe('management')
  expect(bucketForRoles(['quality_manager'])).toBe('management')
  // real MillStory rosters: supervisors also carry floor roles
  expect(bucketForRoles(['supervisor', 'miller', 'ops_manager', 'inventory_manager', 'siever'])).toBe('management')  // Sonu
  expect(bucketForRoles(['quality_manager', 'inventory_manager', 'ops_manager'])).toBe('management')        // Vedika
  expect(bucketForRoles(['ops_manager', 'plant_manager'])).toBe('management')                                 // Shobhit
  expect(bucketForRoles(['accountant', 'analyst', 'hr'])).toBe('management')                                   // Devi
  expect(bucketForRoles(['siever', 'ops_manager'])).toBe('management')
  expect(bucketForRoles(['accountant', 'analyst'])).toBe('management')
  expect(bucketForRoles([])).toBe('contract')
  expect(bucketForRoles(undefined)).toBe('contract')
  expect(bucketForRoles(['unknown_role'])).toBe('contract')
})

// ── Task 1: misLine round-trips through the admin category save ───────────────
describe('misLine on expense categories', () => {
  let orgId: string
  beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

  test('valid misLine persists (incl. explicit excluded); invalid/missing → unchosen (empty), never silently excluded', async () => {
    const res = await as({ roles: ['plant_manager'], orgId, uid: 'pm' })
      .patch('/api/admin/scheduling-config')
      .send({ expenseCategories: [
        { key: 'rent', label: 'Rent', costType: 'overhead', misLine: 'rent_utilities', usableFor: ['expense'] },
        { key: 'grain', label: 'Grain', costType: 'excluded', misLine: 'excluded', usableFor: ['expense'] }, // explicit deliberate exclusion
        { key: 'weird', label: 'Weird', costType: 'overhead', misLine: 'not_a_line', usableFor: ['expense'] },
        { key: 'power', label: 'Power', costType: 'overhead', usableFor: ['expense'] }, // no misLine → unchosen
      ] })
    expect(res.status).toBe(200)
    const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
    const byKey = Object.fromEntries(org.settings.expenseCategories.map((c: any) => [c.key, c.misLine]))
    expect(byKey.rent).toBe('rent_utilities')
    expect(byKey.grain).toBe('excluded')   // explicit deliberate exclusion is preserved
    expect(byKey.weird).toBe('')           // invalid → unchosen, NOT masked as intentional-excluded
    expect(byKey.power).toBe('')           // missing → unchosen
  })
})

// ── Task 3: labourByRole splits the wage bill by worker role ──────────────────
describe('labourByRole', () => {
  let orgId: string
  beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

  test('open month: active wages bucket by role, employment-gated (Phase 6)', async () => {
    const User = (await import('./models/User')).default
    const WorkerWage = (await import('./models/WorkerWage')).default
    const { labourByRole } = await import('./services/payroll')
    const JOINED = new Date('2026-01-01')
    await User.create({ orgId, firebaseUid: 'u-mill', email: 'm@x', displayName: 'Miller', roles: ['miller'], joinedOn: JOINED })
    await User.create({ orgId, firebaseUid: 'u-qa', email: 'q@x', displayName: 'QA', roles: ['quality_manager'], joinedOn: JOINED })
    await User.create({ orgId, firebaseUid: 'u-boss', email: 'b@x', displayName: 'Boss', roles: ['ops_manager', 'packer'], joinedOn: JOINED })
    // 'u-ghost' has a WorkerWage row but no User doc at all — under the Phase 6 employment pivot
    // (design §5) there is no way to establish it is employed, so it is excluded from the pool,
    // not defaulted into 'contract' the way it used to be. That is the fix, not a regression: an
    // orphaned wage row should not cost the mill money forever with no way to ever resolve it.
    for (const [uid, w] of [['u-mill', 15000], ['u-qa', 30000], ['u-boss', 46000], ['u-ghost', 9000]] as [string, number][])
      await WorkerWage.create({ orgId, userId: uid, userName: uid, monthlyWage: w, effectiveMonth: '2026-08', createdBy: 'u' })

    // Fully-elapsed month (now past Aug) → fraction 1 → full register wages, so bucket logic is exact.
    const r = await labourByRole(orgId, '2026-08', new Date('2026-09-05T00:00:00Z'))
    expect(r.source).toBe('estimate')
    expect(r.proRata.fraction).toBe(1)
    expect(r.contract).toBe(15000)           // miller only — 'u-ghost' has no User doc, excluded
    expect(r.management).toBe(76000)         // QA + ops_manager (wins over packer)

    // Mid-month (day 12 of 31) → every register bucket pro-rated by 12/31.
    const mid = await labourByRole(orgId, '2026-08', new Date('2026-08-12T04:30:00Z'))
    expect(mid.proRata).toEqual({ day: 12, days: 31, fraction: 12 / 31 })
    expect(mid.contract).toBeCloseTo(15000 * 12 / 31, 2)
    expect(mid.management).toBeCloseTo(76000 * 12 / 31, 2)
  })

  // Design §5's whole point: the CM MIS figure (labourCostForMonth/sumWagePool) and the detailed
  // P&L split (labourByRole) must never disagree about who is in the labour pool. Both now go
  // through the SAME services/wages.ts employmentBoundedWagePool, so this asserts that by
  // construction rather than by coincidentally-matching arithmetic.
  test('a departed worker is excluded from BOTH labourByRole and labourCostForMonth identically', async () => {
    const User = (await import('./models/User')).default
    const WorkerWage = (await import('./models/WorkerWage')).default
    const { labourByRole, labourCostForMonth } = await import('./services/payroll')
    const JOINED = new Date('2026-01-01')
    await User.create({ orgId, firebaseUid: 'u-mill', email: 'm@x', displayName: 'Miller', roles: ['miller'], joinedOn: JOINED })
    await User.create({ orgId, firebaseUid: 'u-left', email: 'l@x', displayName: 'Left', roles: ['packer'], joinedOn: JOINED, leftOn: new Date('2026-07-31') })
    await WorkerWage.create({ orgId, userId: 'u-mill', userName: 'Miller', monthlyWage: 15000, effectiveMonth: '2026-08', createdBy: 'u' })
    await WorkerWage.create({ orgId, userId: 'u-left', userName: 'Left', monthlyWage: 9000, effectiveMonth: '2026-08', createdBy: 'u' })

    const now = new Date('2026-09-05T00:00:00Z')   // fully-elapsed August
    const role = await labourByRole(orgId, '2026-08', now)
    const cm = await labourCostForMonth(orgId, '2026-08', now)

    expect(role.contract).toBe(15000)                                          // 'u-left' departed before August
    expect(cm).toEqual({ amount: 15000, source: 'estimate' })
    expect(role.contract + role.management).toBe(cm.amount)
  })
})

// ── Task 4: MisOverride persistence ───────────────────────────────────────────
describe('MisOverride', () => {
  let orgId: string
  beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

  test('sanitize drops unknown lines/channels/bad numbers; set then get round-trips + replaces', async () => {
    const { sanitizeOverrides, getOverrides, setOverrides } = await import('./services/misOverride')
    const clean = sanitizeOverrides({
      free_samples: { G1: 60000, G2: '30000', bad: -5 },     // -5 dropped
      not_a_line: { G1: 10 },                                 // dropped
      perf_marketing: { G1: 45000 },
    })
    expect(clean).toEqual({ free_samples: { G1: 60000, G2: 30000 }, perf_marketing: { G1: 45000 } })

    await setOverrides(orgId, '2026-08', clean, 'pm')
    expect(await getOverrides(orgId, '2026-08')).toEqual(clean)

    await setOverrides(orgId, '2026-08', { free_samples: { G1: 99999 } }, 'pm')  // replaces
    expect(await getOverrides(orgId, '2026-08')).toEqual({ free_samples: { G1: 99999 } })
  })
})

// ── Task 5: computePnlReport assembler ────────────────────────────────────────
test('staff pay: bank narration → person → line', async () => {
  const { payeeOf, staffLineFor } = await import('./services/staffPay')
  expect(payeeOf('NEFT-DEVI B-CMS3442659400625')).toBe('DEVI B')
  expect(payeeOf('UPI/B  DEVI/SBIN/405880871679/Payment from')).toBe('B DEVI')
  expect(payeeOf('SentIMPS635213987828SHOBHIT BH/SBINX6663/salary')).toBe('SHOBHIT BH')
  const office = [{ name: 'RAJA', line: 'management' as const }, { name: 'DEVI', line: 'management' as const }]
  expect(staffLineFor('RAJA MANI', office)).toEqual({ name: 'RAJA', line: 'management' })
  expect(staffLineFor('RAJKUMAR DAS', office).line).toBe('contract')
  expect(staffLineFor('SHREEDEVI', office).line).toBe('contract')
  expect(staffLineFor('B DEVI', office).line).toBe('management')
})

test('matching claims to payments stays bounded when someone files hundreds of claims', async () => {
  const { matchClaims } = await import('./services/reimbursementPay')
  const at = new Date('2026-08-08'), date = new Date('2026-08-10')
  const claim = (total: number, createdAt = at) => ({ name: 'Sonu', total, createdAt, lines: [{ categoryKey: 'consumables', amount: total }] })
  // the real case: 13 claims settled by one transfer
  const real = [335, 438, 270, 130, 420, 111, 173, 600, 750, 830, 830, 656, 1276].map(n => claim(n))
  expect(matchClaims([{ date, payee: 'SONU YADHAV', amount: 6819 }], real)[0].parts).toHaveLength(13)
  const many = Array.from({ length: 600 }, (_, i) => claim(100 + i * 1.37 + (i % 7) * 0.11, new Date('2026-07-01')))
  const t0 = Date.now()
  matchClaims(Array.from({ length: 20 }, (_, i) => ({ date, payee: 'SONU YADHAV', amount: 90000 + i })), many)
  expect(Date.now() - t0).toBeLessThan(5000)
})

describe('computePnlReport', () => {
  let orgId: string
  // Revenue is GRN-basis: give the fixtures' PO a GRN on file (no reconciliation → accepted in full) for
  // both channels, so the existing figures still hold. GRN-specific behaviour has its own tests below.
  beforeEach(async () => {
    await connectDB(); orgId = await makeOrg()
    const GrnReceipt = (await import('./models/GrnReceipt')).default
    for (const g of ['G1', 'G2']) await GrnReceipt.create({ orgId, poNumber: 'PO-T', clientGstin: g, grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: `h-${g}` }] })
  })

  async function seedTwoChannel() {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const PackingMaterial = (await import('./models/PackingMaterial')).default
    const MaterialBom = (await import('./models/MaterialBom')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const ProductionJob = (await import('./models/ProductionJob')).default
    const Challan = (await import('./models/Challan')).default
    const WorkerWage = (await import('./models/WorkerWage')).default
    const User = (await import('./models/User')).default
    const Expense = (await import('./models/Expense')).default
    const sku = 'RAGI-1KG', variety = 'ragi'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL', receivedBy: 'u' })
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }], updatedBy: 'u' })
    // two revenue channels buying the same SKU, G1 twice the volume of G2
    for (const g of ['G1', 'G2']) await ClientSkuMapping.create({ orgId, clientGstin: g, clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'confirmed', grainVariety: variety })
    const job = await ProductionJob.create({ orgId, grainVariety: variety, clientGstin: 'G1', clientName: 'Zomato', clientSku: sku, product: 'Ragi', productCategory: 'flour', qty: 300, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
    await Challan.create({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 200, dispatchedWeightKg: 200, gstRate: 0.05, unitSellPrice: 60 }] })
    await Challan.create({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-11'), clientGstin: 'G2', clientName: 'Firstclub', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 100, gstRate: 0.05, unitSellPrice: 60 }] })
    // labour: miller (contract) + ops_manager (management). joinedOn is required for either to
    // survive the Phase 6 employment gate (services/wages.ts employmentBoundedWagePool) — without
    // it they'd silently vanish from labourByRole's open-month pool (design §5).
    await User.create({ orgId, firebaseUid: 'u-mill', email: 'm@x', displayName: 'Miller', roles: ['miller'], joinedOn: new Date('2026-01-01') })
    await User.create({ orgId, firebaseUid: 'u-ops', email: 'o@x', displayName: 'Ops', roles: ['ops_manager'], joinedOn: new Date('2026-01-01') })
    await WorkerWage.create({ orgId, userId: 'u-mill', userName: 'Miller', monthlyWage: 15000, effectiveMonth: '2026-08', createdBy: 'u' })
    await WorkerWage.create({ orgId, userId: 'u-ops', userName: 'Ops', monthlyWage: 40000, effectiveMonth: '2026-08', createdBy: 'u' })
    // expenses: electricity (→electricity), salary (→management_salary)
    await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': [
      { key: 'electricity', label: 'Electricity', costType: 'overhead', misLine: 'electricity', usableFor: ['expense'], active: true },
      { key: 'salary', label: 'Salary', costType: 'overhead', misLine: 'management_salary', usableFor: ['expense'], active: true },
    ] } })
    await Expense.create({ orgId, loggedBy: 'u', createdBy: 'u', status: 'verified',
      lines: [{ categoryKey: 'electricity', categoryLabel: 'Electricity', amount: 1000, expenseDate: new Date('2026-08-12') }] })
    await Expense.create({ orgId, loggedBy: 'u', createdBy: 'u', status: 'verified',
      lines: [{ categoryKey: 'salary', categoryLabel: 'Salary', amount: 5000, expenseDate: new Date('2026-08-12') }] })
    return { sku }
  }

  const line = (rep: any, key: string) => rep.lines.find((l: any) => l.key === key)

  test('per-channel base, revenue-allocation, and EBITDA reconciliation', async () => {
    await seedTwoChannel()
    const { computePnlReport } = await import('./services/pnl')
    // Staff cost is what the bank paid, in the month paid — not the 15000 + 40000 on the wage register.
    const BankStatement = (await import('./models/BankStatement')).default
    const pay = (description: string, amount: number, categoryKey: string, direction = 'out') => ({ date: new Date('2026-08-07'), direction, amount, categoryKey, description })
    await BankStatement.create({ orgId, month: '2026-08', accountLabel: 'A', status: 'committed', uploadedBy: 'u',
      lines: [pay('NEFT-MILLER KUMAR-CMS3442659400631', 14000, 'wages'), pay('NEFT-OPS B-CMS3442659400632', 41000, 'salary'), pay('UPI/OPS  B/SBIN/405880871679/refund', 500, 'salary', 'in')] })
    await BankStatement.create({ orgId, month: '2026-08', accountLabel: 'B', status: 'committed', uploadedBy: 'u', lines: [pay('UPI/OPS  B/SBIN/405880871679/ot', 700, 'overtime')] })
    await BankStatement.create({ orgId, month: '2026-08', accountLabel: 'C', status: 'draft', uploadedBy: 'u', lines: [pay('NEFT-OPS B-CMS3442659400633', 9999, 'salary')] })
    await BankStatement.create({ orgId, month: '2026-09', accountLabel: 'A', status: 'committed', uploadedBy: 'u', lines: [pay('NEFT-OPS B-CMS3442659400634', 8888, 'salary')] })
    const rep = await computePnlReport(orgId, '2026-08', null, new Date('2026-09-05T00:00:00Z'))

    expect(rep.channels.map((c: any) => c.key).sort()).toEqual(['G1', 'G2', 'dtc'])
    expect(rep.revenue.combined).toBe(200 * 60 + 100 * 60)   // 18000

    // company-wide expense splits by revenue: electricity 1000 → G1 gets 2/3
    const elec = line(rep, 'electricity')
    expect(elec.combined).toBe(1000)
    expect(elec.cells.G1).toBe(667)   // round(1000 * 12000/18000)
    expect(elec.cells.G2).toBe(333)

    // staff lines: committed statements only, both accounts, this month, money out
    expect(line(rep, 'contract_wages').combined).toBe(14000)
    expect(line(rep, 'supervisor_qa')).toBeUndefined()
    // neither payroll's 40000 nor the 5000 logged under Salary is added on top of the bank
    expect(line(rep, 'management_salary').combined).toBe(41700)
    expect(rep.staffPay).toMatchObject({ statementsFound: 2, rows: [{ payee: 'OPS', line: 'management', amount: 41700, payments: 2 }, { payee: 'MILLER KUMAR', line: 'contract', amount: 14000, payments: 1 }] })
    // and it is counted once: never again as unlogged spend, even with that switched on
    expect(rep.unlogged.rows).toEqual([])
    const { setUnloggedApplied } = await import('./services/misOverride')
    await setUnloggedApplied(orgId, '2026-08', true, 'u')
    expect(line(await computePnlReport(orgId, '2026-08', null), 'management_salary').combined).toBe(41700)

    // EBITDA reconciles: revenue − Σ cost lines
    const netCost = rep.lines.filter((l: any) => l.kind === 'line').reduce((s: number, l: any) => s + l.combined, 0)
    expect(line(rep, 'ebitda').combined).toBe(rep.revenue.combined - netCost)
    // CM1 = revenue − Σ cm1 lines
    const cm1Cost = rep.lines.filter((l: any) => l.tier === 'cm1' && l.kind === 'line').reduce((s: number, l: any) => s + l.combined, 0)
    expect(line(rep, 'cm1').combined).toBe(rep.revenue.combined - cm1Cost)
    // no compare month → bps 0
    expect(line(rep, 'ebitda').bps).toBe(0)
  })

  test('income rows: product sales incl. GST, less GST, plus by-product = revenue; margins and % run from it', async () => {
    const challan = (await import('./models/Challan')).default
    await seedTwoChannel()
    const { computePnlReport } = await import('./services/pnl')
    const noGst = await computePnlReport(orgId, '2026-08', null)
    await challan.updateMany({ orgId }, { $set: { 'lines.$[].gstRate': 5 } })
    const BankStatement = (await import('./models/BankStatement')).default
    await BankStatement.create({ orgId, month: '2026-08', accountLabel: 'A', status: 'committed', uploadedBy: 'u',
      lines: [{ date: new Date('2026-08-05'), direction: 'in', amount: 1000, categoryKey: 'choker_sale' }] })
    const rep = await computePnlReport(orgId, '2026-08', null)

    expect(rep.revenue.productSales.combined).toBe(18900)   // 18000 + 5%
    expect(rep.revenue.gst.combined).toBe(900)
    expect(rep.revenue.byProduct).toEqual({ cells: { G1: 667, G2: 333, dtc: 0 }, combined: 1000 })
    expect(rep.revenue.combined).toBe(19000)
    for (const ch of ['G1', 'G2', 'dtc']) expect(rep.revenue.cells[ch]).toBe(rep.revenue.productSales.cells[ch] - rep.revenue.gst.cells[ch] + rep.revenue.byProduct.cells[ch])
    // GST never reaches a margin; shared costs are still split by product sales
    expect(line(rep, 'ebitda').combined).toBe(line(noGst, 'ebitda').combined + 1000)
    expect(line(rep, 'electricity').cells).toEqual(line(noGst, 'electricity').cells)
    expect(line(rep, 'electricity').pct).toBeCloseTo(1000 / 19000 * 100, 5)
    // the comparison month is measured the same way: a month against itself moves nothing
    const self = await computePnlReport(orgId, '2026-08', '2026-08')
    expect(self.lines.filter((l: any) => l.bps !== 0)).toEqual([])
  })

  test('DTC: typed-in revenue (incl. GST), raw and packaging; carries its share of overheads, none of the computed pool', async () => {
    await seedTwoChannel()
    const { computePnlReport } = await import('./services/pnl')
    const { setOverrides, sanitizeOverrides } = await import('./services/misOverride')
    const now = new Date('2026-09-05T00:00:00Z')
    const before = await computePnlReport(orgId, '2026-08', null, now)
    // DTC revenue ₹18,900 incl. 5% GST → ₹18,000 ex-GST: same as the B2B total, so it takes half of each overhead.
    const clean = sanitizeOverrides({ __revenue__: { dtc: 18900, G1: 5 }, raw_material: { dtc: 7000 }, packing: { dtc: 1500 } })
    expect(clean.__revenue__).toEqual({ dtc: 18900 })   // revenue is typed in for DTC only
    await setOverrides(orgId, '2026-08', clean, 'pm')

    const ex = await computePnlReport(orgId, '2026-08', null, now)
    expect(ex.revenue.cells.dtc).toBe(18000)
    expect(ex.revenue.gst.cells.dtc).toBe(900)
    expect(line(ex, 'raw_material').cells.dtc).toBe(7000)
    expect(line(ex, 'packing').cells.dtc).toBe(1500)
    expect(line(ex, 'electricity').cells.dtc).toBe(500)
    expect(line(ex, 'electricity').combined).toBe(1000)
    // B2B channels' computed raw is untouched by DTC
    expect(line(ex, 'raw_material').cells.G1).toBe(line(before, 'raw_material').cells.G1)
    // combined EBITDA moves by exactly DTC revenue − its raw − its packaging (overheads are only re-split)
    expect(line(ex, 'ebitda').combined).toBe(line(before, 'ebitda').combined + 18000 - 7000 - 1500)

    expect(ex.revenue.productSales.cells.dtc).toBe(18900)   // what was typed
  })

  test('a saved override replaces a manual line and moves EBITDA', async () => {
    await seedTwoChannel()
    const { computePnlReport } = await import('./services/pnl')
    const { setOverrides } = await import('./services/misOverride')
    const before = await computePnlReport(orgId, '2026-08', null)
    const ebitdaBefore = line(before, 'ebitda').combined

    await setOverrides(orgId, '2026-08', { free_samples: { G1: 3000, G2: 1500 } }, 'pm')
    const after = await computePnlReport(orgId, '2026-08', null)
    expect(line(after, 'free_samples').combined).toBe(4500)
    // free_samples is a CM2 cost → EBITDA drops by 4500
    expect(line(after, 'ebitda').combined).toBe(ebitdaBefore - 4500)
  })

  test('by-product sales are revenue — they raise CM1 and EBITDA', async () => {
    await seedTwoChannel()
    const { computePnlReport } = await import('./services/pnl')
    const { setOverrides } = await import('./services/misOverride')
    const before = await computePnlReport(orgId, '2026-08', null)
    const cm1Before = line(before, 'cm1').combined
    const ebitdaBefore = line(before, 'ebitda').combined

    // Choker sales come from the bank: money in tagged choker_sale. A saved manual figure is ignored now.
    await setOverrides(orgId, '2026-08', { by_product_sales: { G1: 99999 } }, 'pm')
    const BankStatement = (await import('./models/BankStatement')).default
    await BankStatement.create({ orgId, month: '2026-08', accountLabel: 'HDFC', status: 'committed', uploadedBy: 'u', lines: [
      { date: new Date('2026-08-05'), direction: 'in', amount: 2000, categoryKey: 'choker_sale', categoryLabel: 'Choker Sale', counterparty: 'Feed co' },
      { date: new Date('2026-08-20'), direction: 'in', amount: 1000, categoryKey: 'choker_sale', categoryLabel: 'Choker Sale', counterparty: 'Feed co' },
      { date: new Date('2026-08-21'), direction: 'in', amount: 500, categoryKey: 'other_income', categoryLabel: 'Other', counterparty: 'X' },
    ] })
    const after = await computePnlReport(orgId, '2026-08', null)
    expect(after.revenue.byProduct.combined).toBe(3000)
    expect(after.revenue.combined).toBe(before.revenue.combined + 3000)
    expect(line(after, 'cm1').combined).toBe(cm1Before + 3000)
    expect(line(after, 'ebitda').combined).toBe(ebitdaBefore + 3000)
  })

  test('bps = (pct − comparePct) × 100 vs the comparison month', async () => {
    await seedTwoChannel()
    const { computePnlReport } = await import('./services/pnl')
    // compare month with no data → its electricity pct is 0, so bps = round(thisPct*100)
    const rep = await computePnlReport(orgId, '2026-08', '2026-07')
    const elec = line(rep, 'electricity')
    expect(elec.bps).toBe(Math.round(elec.pct * 100))
  })

  // ── Task 6: routes ──────────────────────────────────────────────────────────
  test('GET /pnl is money-gated; PUT overrides then GET reflects the saved figure', async () => {
    await seedTwoChannel()
    // non-money role → 403
    const denied = await as({ roles: ['supervisor'], orgId, uid: 's' }).get('/api/reports/pnl?month=2026-08')
    expect(denied.status).toBe(403)

    const pm = { roles: ['plant_manager'], orgId, uid: 'pm' }
    const ok = await as(pm).get('/api/reports/pnl?month=2026-08&compare=')
    expect(ok.status).toBe(200)
    expect(ok.body.channels.map((c: any) => c.key).sort()).toEqual(['G1', 'G2', 'dtc'])
    expect(ok.body.lines.find((l: any) => l.key === 'ebitda').bps).toBe(0)  // compare disabled

    const put = await as(pm).put('/api/reports/pnl/overrides')
      .send({ month: '2026-08', overrides: { free_samples: { G1: 2000 }, junk: { G1: 1 } } })
    expect(put.status).toBe(200)
    expect(put.body.overrides).toEqual({ free_samples: { G1: 2000 } })   // junk stripped

    const after = await as(pm).get('/api/reports/pnl?month=2026-08')
    expect(after.body.lines.find((l: any) => l.key === 'free_samples').combined).toBe(2000)
  })

  // ── cost-gap disclosure (parity with mis.ts) ─────────────────────────────────
  test('job-less dispatch line is costed via the mapping variety, not silently ₹0 / flagged', async () => {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const Challan = (await import('./models/Challan')).default
    const sku = 'JL-1KG', variety = 'ragi'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL', receivedBy: 'u' })
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'confirmed', grainVariety: variety })
    // job-less line via raw collection (jobId is `required` on the schema — see grnDispatchRecognition)
    await Challan.collection.insertOne({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ jobId: null, clientSku: sku, dispatchedUnits: 100, dispatchedWeightKg: 300, unitSellPrice: 60, gstRate: 0.05 }] } as any)

    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    expect(rep.costGapFlags?.find(f => f.sku === sku)).toBeUndefined()   // not flagged
    expect(rep.revenue.cells.G1).toBe(100 * 60)
    expect(line(rep, 'raw_material').cells.G1).toBe(300 * 40)            // costed, not ₹0
  })

  // A grain price is a snapshot of what was known DURING the reported month. Buying at a new price
  // later must not reach back and restate a month that has already closed — before this, the cost
  // lookup took the newest priced lot as of *now*, with no date bound, so every past month moved on
  // every purchase. Here August is reported after a much dearer September lot exists.
  test('a lot received AFTER the reported month does not restate it', async () => {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const Challan = (await import('./models/Challan')).default
    const sku = 'ASOF-1KG', variety = 'ragi'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'AUG', receivedBy: 'u' })
    // bought dearer the following month — must not touch August
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 400, receivedAt: new Date('2026-09-05'), qtyReceived: 5000, lotId: 'SEP', receivedBy: 'u' })
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'confirmed', grainVariety: variety })
    await Challan.collection.insertOne({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ jobId: null, clientSku: sku, dispatchedUnits: 100, dispatchedWeightKg: 100, unitSellPrice: 60, gstRate: 0.05 }] } as any)

    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    expect(line(rep, 'raw_material').cells.G1).toBe(100 * 40)   // August price, NOT September's 400
  })

  // Prices apply forward from the day they change (Tahsin 2026-12-09): a dispatch takes the latest price on or before
  // its own day, not the month-end price — so a mid-month rise costs only the dispatches from that day on.
  test('a mid-month price change costs only the dispatches on or after it', async () => {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const Challan = (await import('./models/Challan')).default
    const sku = 'MIDMONTH-1KG', variety = 'ragi'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'EARLY', receivedBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 50, receivedAt: new Date('2026-08-15T04:30:00Z'), qtyReceived: 5000, lotId: 'MID', receivedBy: 'u' })   // 10:00 IST
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'confirmed', grainVariety: variety })
    const ship = (at: string) => Challan.collection.insertOne({ orgId, status: 'dispatched', dispatchedAt: new Date(at), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ jobId: null, clientSku: sku, dispatchedUnits: 100, dispatchedWeightKg: 100, unitSellPrice: 60, gstRate: 0.05 }] } as any)
    await ship('2026-08-10')
    await ship('2026-08-15T02:00:00Z')   // same IST day as the rise, earlier hour: the day's price applies
    await ship('2026-08-20')

    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    expect(line(rep, 'raw_material').cells.G1).toBe(100 * 40 + 100 * 50 + 100 * 50)   // not 300 × 50
  })

  test('a line uncosted only because its SKU mapping awaits confirmation is flagged unconfirmed_mapping', async () => {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const Challan = (await import('./models/Challan')).default
    const sku = 'PENDING-1KG', variety = 'bajra'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-07-01'), qtyReceived: 500, lotId: 'PB', receivedBy: 'u' })
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'pending', grainVariety: variety })
    await Challan.collection.insertOne({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ jobId: null, clientSku: sku, dispatchedUnits: 10, dispatchedWeightKg: 10, unitSellPrice: 60, gstRate: 0.05 }] } as any)
    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    expect(rep.costGapFlags?.find(f => f.sku === sku)?.reason).toBe('unconfirmed_mapping')
  })

  // The yield gross-up is raw = flour ÷ yieldPct. It used to be `1 + (1 - yieldPct)` — the first-order
  // expansion of 1/y, which is close at high yields but understates grain badly as yield falls. Pinned
  // at 0.80, where the two disagree most: 1/0.8 = 1.25 vs the old approximation's 1.20.
  test('raw cost grosses up by 1/yieldPct, not the linear approximation', async () => {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const Challan = (await import('./models/Challan')).default
    const sku = 'LOWYIELD-1KG', variety = 'ragi'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL', receivedBy: 'u' })
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 0.8, productType: 'milled', updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'confirmed', grainVariety: variety })
    await Challan.collection.insertOne({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [{ jobId: null, clientSku: sku, dispatchedUnits: 100, dispatchedWeightKg: 100, unitSellPrice: 60, gstRate: 0.05 }] } as any)

    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    expect(line(rep, 'raw_material').cells.G1).toBe(Math.round(100 * (1 / 0.8) * 40))   // 5000, not 4800
  })

  test('tagged unpriced line is excluded + flagged; untagged production is NEVER flagged unpriced', async () => {
    const RawMaterial = (await import('./models/RawMaterial')).default
    const GrainLot = (await import('./models/GrainLot')).default
    const ProductConfig = (await import('./models/ProductConfig')).default
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const ProductionJob = (await import('./models/ProductionJob')).default
    const Challan = (await import('./models/Challan')).default
    const variety = 'ragi'
    const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL', receivedBy: 'u' })
    await ProductConfig.create({ orgId, productKey: variety, rawMaterialId: rm._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
    const job = await ProductionJob.create({ orgId, grainVariety: variety, clientSku: 'INT-1KG', product: 'Ragi', productCategory: 'flour', qty: 100, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
    // (a) tagged line with NO confirmed mapping and no unitSellPrice → price 0 → unpriced, excluded
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: 'PRICED-1KG', productLabel: 'p', nlc: 60, gstRate: 0.05, status: 'confirmed', grainVariety: variety })
    await Challan.create({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [
        { clientSku: 'PRICED-1KG', jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 100, unitSellPrice: 60, gstRate: 0.05 },
        { clientSku: 'NOPRICE-1KG', jobId: job._id, dispatchedUnits: 50, dispatchedWeightKg: 50, gstRate: 0.05 },   // no price, no mapping
      ] })
    // (b) untagged production (no clientGstin) — legitimately has no price; must NOT be flagged unpriced.
    // clientGstin is schema-required, so an untagged challan can only exist via a raw insert.
    await Challan.collection.insertOne({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-11'), clientName: 'Internal', createdBy: 'u',
      lines: [{ clientSku: 'INT-1KG', jobId: job._id, dispatchedUnits: 20, dispatchedWeightKg: 20, gstRate: 0.05 }] } as any)

    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    const flagged = rep.costGapFlags ?? []
    expect(flagged.find(f => f.sku === 'NOPRICE-1KG')?.reason).toBe('unpriced')  // tagged unpriced → flagged
    expect(flagged.find(f => f.sku === 'INT-1KG')).toBeUndefined()               // untagged → NOT flagged
    expect(rep.revenue.cells.G1).toBe(100 * 60)                                  // excludes the unpriced 50 units
    // untagged production's raw cost still lands in the pool (allocated to G1, the only channel)
    expect(line(rep, 'raw_material').cells.G1).toBe((100 + 20) * 40)             // PRICED direct + INT pooled
  })

  // ── GRN basis ───────────────────────────────────────────────────────────────────────────────
  test('GRN basis: no GRN → held out (revenue and cost); partial GRN → accepted share of revenue, full cost', async () => {
    const { sku } = await seedTwoChannel()                       // G1 200u, G2 100u @ ₹60, raw ₹40/kg ÷0.9
    const GrnReceipt = (await import('./models/GrnReceipt')).default
    const AccountEntry = (await import('./models/AccountEntry')).default
    await GrnReceipt.deleteOne({ orgId, poNumber: 'PO-T', clientGstin: 'G2' })          // G2: no GRN yet
    await GrnReceipt.updateOne({ orgId, poNumber: 'PO-T', clientGstin: 'G1' }, { $set: { reconciliation: {   // G1: 150 of 200 accepted
      lines: [{ clientSku: sku, dispatchedUnits: 200, receivedUnits: 150, qtyStatus: 'short' }] } } })
    // the old AR shortfall row must no longer move MIS revenue (would double-count the 50 short)
    await AccountEntry.create({ orgId, type: 'receivable', status: 'open', party: { gstin: 'G1', name: 'Zomato' },
      source: { kind: 'grn_credit', id: new (await import('mongoose')).default.Types.ObjectId(), ref: 'PO-T' }, amount: -3000, termsDays: 0, issuedAt: new Date('2026-08-20') })
    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null, new Date('2026-09-05T00:00:00Z'))
    expect(rep.revenue.cells.G1).toBe(150 * 60)
    expect(rep.revenue.cells.G2 ?? 0).toBe(0)
    expect(line(rep, 'raw_material').combined).toBe(Math.round(200 / 0.9 * 40))   // G1's full 200 units; G2's held out
    expect(rep.awaitingGrn).toEqual({ lines: 1, value: 100 * 60 })
  })

  // One PO, several shipments (FirstClub): a GRN releases only the shipment it receipts, never its siblings.
  test('GRN basis: on a part-delivered PO a shipment without its own GRN is held out, revenue and cost', async () => {
    const { sku } = await seedTwoChannel()                       // G1 200u, G2 100u @ ₹60, raw ₹40/kg ÷0.9
    const GrnReceipt = (await import('./models/GrnReceipt')).default
    const Challan = (await import('./models/Challan')).default
    const ship = (day: string, units: number) => Challan.create({ orgId, status: 'dispatched', dispatchedAt: new Date(day), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-M'], createdBy: 'u',
      lines: [{ clientSku: sku, dispatchedUnits: units, dispatchedWeightKg: units, gstRate: 0.05, unitSellPrice: 60 }] })
    const first = await ship('2026-08-12', 100), second = await ship('2026-08-20', 50)
    const next = await ship('2026-09-02', 30)                     // another month's shipment, also waiting
    const grn = (fileHash: string, ids: any[]) => ({ uploadedAt: new Date('2026-08-13'), uploadedBy: 'u', fileHash, challanIds: ids })
    const recon = (receivedUnits: number) => ({ lines: [{ clientSku: sku, dispatchedUnits: 180, receivedUnits, qtyStatus: 'short' }] })
    await GrnReceipt.create({ orgId, poNumber: 'PO-M', clientGstin: 'G1', grns: [grn('m1', [first._id])], reconciliation: recon(90) })
    const { computePnlReport } = await import('./services/pnl')
    const run = () => computePnlReport(orgId, '2026-08', null, new Date('2026-09-05T00:00:00Z'))
    let rep = await run()
    expect(rep.revenue.cells.G1).toBe((200 + 90) * 60)            // 90 of the first 100 accepted
    expect(Math.abs(line(rep, 'raw_material').combined - 400 / 0.9 * 40)).toBeLessThanOrEqual(1)   // (each channel rounds) PO-T both channels + first shipment in full
    expect(rep.awaitingGrn).toEqual({ lines: 1, value: 50 * 60 })
    // its own GRN lands → both sides book
    await GrnReceipt.updateOne({ orgId, poNumber: 'PO-M' }, { $push: { grns: grn('m2', [second._id]) }, $set: { reconciliation: recon(140) } })
    rep = await run()
    expect(rep.revenue.cells.G1).toBe(Math.round((200 + 150 * (140 / 150)) * 60))
    expect(rep.awaitingGrn).toEqual({ lines: 0, value: 0 })
    // one GRN for both shipments but linked to the first only: 140 received can't all be the first 100
    await GrnReceipt.updateOne({ orgId, poNumber: 'PO-M' }, { $set: { grns: [grn('m1', [first._id])] } })
    rep = await run()
    expect(rep.revenue.cells.G1).toBe((200 + 140) * 60)
    expect(rep.awaitingGrn).toEqual({ lines: 0, value: 0 })
    // a GRN we could not tie to any shipment might be anyone's: nothing on the PO is held
    await GrnReceipt.updateOne({ orgId, poNumber: 'PO-M' }, { $set: { grns: [grn('m1', [first._id]), grn('m3', [])] } })
    expect((await run()).awaitingGrn).toEqual({ lines: 0, value: 0 })
    expect(next).toBeTruthy()
  })

  test('GRN basis: a GRN filed only on B2B Billing releases the shipment whose invoice it prints, not its siblings', async () => {
    const { sku } = await seedTwoChannel()
    const GrnDocument = (await import('./models/GrnDocument')).default
    const Challan = (await import('./models/Challan')).default
    for (const [day, no] of [['2026-08-12', 'MS000901'], ['2026-08-20', 'MS000902']])
      await Challan.create({ orgId, status: 'dispatched', dispatchedAt: new Date(day), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-D'], externalInvoiceNo: no, createdBy: 'u',
        lines: [{ clientSku: sku, dispatchedUnits: 10, dispatchedWeightKg: 10, gstRate: 0.05, unitSellPrice: 60 }] })
    await GrnDocument.create({ orgId, fileHash: 'd1', source: 'upload', uploadedAt: new Date(), uploadedBy: 'u', clientGstin: 'G1', grnNumber: 'D1', poNumber: 'PO-D',
      lines: [{ clientSku: sku, qty: 10, invoiceNo: 'MS000901', invoiceKey: 'MS000901' }] })
    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null, new Date('2026-09-05T00:00:00Z'))
    expect(rep.revenue.cells.G1).toBe((200 + 10) * 60)
    expect(rep.awaitingGrn).toEqual({ lines: 1, value: 10 * 60 })
  })

  test('GST: revenue stays ex-GST; GST on it is reported per channel at each line\'s own rate', async () => {
    await seedTwoChannel()
    const Challan = (await import('./models/Challan')).default
    await Challan.updateMany({ orgId }, { $set: { 'lines.$[].gstRate': 5 } })
    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null, new Date('2026-09-05T00:00:00Z'))
    expect(rep.revenue.cells.G1).toBe(200 * 60)
    expect(rep.revenue.gst.cells.G1).toBe(200 * 60 * 0.05)
    expect(rep.revenue.gst.combined).toBe(300 * 60 * 0.05)
  })

  test('GRN price cross-check: flags a GRN rate that differs from ours; GST-inclusive rate on a no-GST GRN and parser misreads are not flagged', async () => {
    const { sku } = await seedTwoChannel()                       // G1 200u, G2 100u, both PO-T @ ₹60
    const Challan = (await import('./models/Challan')).default
    const GrnDocument = (await import('./models/GrnDocument')).default
    await Challan.updateMany({ orgId }, { $set: { 'lines.$[].gstRate': 5 } })
    const doc = (gstin: string, grnNumber: string, line: any) => GrnDocument.create({ orgId, fileHash: grnNumber, source: 'upload', uploadedAt: new Date(), uploadedBy: 'u',
      clientGstin: gstin, grnNumber, poNumber: 'PO-T', lines: [{ clientSku: sku, qty: 10, priceSource: 'grn', ...line }] })
    await doc('G1', 'GRN-A', { unitRate: 60, gstRate: 5 })                          // agrees
    await doc('G1', 'GRN-B', { unitRate: 58, gstRate: 5 })                          // drifted → flag
    await doc('G1', 'GRN-C', { unitRate: 99, gstRate: 5, amountMismatch: true })    // parser misread → ignored
    await doc('G2', 'GRN-D', { unitRate: 63, gstRate: null })                       // FirstClub-style: 60 × 1.05, no GST printed → agrees
    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null, new Date('2026-09-05T00:00:00Z'))
    expect(rep.revenue.cells.G1).toBe(200 * 60)                  // figure never changes
    expect(rep.priceChecks).toEqual([{ clientGstin: 'G1', clientName: 'Zomato', poNumber: 'PO-T', clientSku: sku, units: 200,
      invoicePrice: 60, grnRates: [58], grnShowsGst: true, grnNumbers: ['GRN-B'] }])
  })

  // Dispatch-only (productionMode 'outsourced') SKUs arrive packed: costed per UNIT from the latest
  // white-label receipt by month end — weight-free, never via a bulk material, no packing BOM expected.
  test('dispatch-only SKU is costed per unit from its latest white-label receipt by month end', async () => {
    const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
    const FinishedGoodsLot = (await import('./models/FinishedGoodsLot')).default
    const Challan = (await import('./models/Challan')).default
    for (const sku of ['OIL-1KG', 'NOCOST-1KG'])
      await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, gstRate: 0.05, status: 'confirmed', productionMode: 'outsourced' })
    const lot = (unitCost: number | undefined, receivedAt: string) => FinishedGoodsLot.create({ orgId, source: 'white_label', clientSku: 'OIL-1KG', productLabel: 'Oil', producedQty: 50, unitCost, receivedAt: new Date(receivedAt), createdBy: 'u' })
    await lot(100, '2026-07-20')
    await lot(120, '2026-08-05')          // latest by month end → used
    await lot(undefined, '2026-08-20')    // no cost typed → skipped
    await lot(999, '2026-09-02')          // after month end → must not restate August
    await Challan.create({ orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'Zomato', poNumbers: ['PO-T'], createdBy: 'u',
      lines: [
        { clientSku: 'OIL-1KG', dispatchedUnits: 10, gstRate: 0.05, unitSellPrice: 200 },      // no weight on purpose
        { clientSku: 'NOCOST-1KG', dispatchedUnits: 5, gstRate: 0.05, unitSellPrice: 200 },    // no receipt at all
      ] })
    const { computePnlReport } = await import('./services/pnl')
    const rep = await computePnlReport(orgId, '2026-08', null)
    expect(line(rep, 'raw_material').cells.G1).toBe(10 * 120)
    expect(rep.revenue.cells.G1).toBe(10 * 200)                       // NOCOST excluded
    const flagged = rep.costGapFlags ?? []
    expect(flagged.find(f => f.sku === 'OIL-1KG')).toBeUndefined()
    expect(flagged.find(f => f.sku === 'NOCOST-1KG')?.reason).toBe('uncosted')
    expect((rep.costWarnings ?? []).find((w: any) => w.sku === 'OIL-1KG')).toBeUndefined()   // no zero_packing noise
  })

  // ── Unlogged bank spend → MIS adjustment ───────────────────────────────────
  // The team pays porters/couriers by UPI but doesn't always log an Expense, so the P&L understates
  // cost. The committed statement is ground truth; the shortfall is netted PER CATEGORY (never per
  // transaction) and folded into that category's misLine pool, but only once the month is opted in.
  describe('unlogged bank spend', () => {
    const CATS = [
      { key: 'outward_logistics', label: 'Outward Logistics', costType: 'direct', misLine: 'outward_logistics', usableFor: ['expense'], active: true },
      { key: 'electricity', label: 'Electricity', costType: 'overhead', misLine: 'electricity', usableFor: ['expense'], active: true },
      { key: 'raw_materials', label: 'Raw Materials', costType: 'direct', misLine: 'excluded', usableFor: ['expense'], active: true },
      { key: 'consumables', label: 'Consumables', costType: 'overhead', misLine: 'sga_others', usableFor: ['expense', 'reimbursement'], active: true },
    ]
    const stmt = async (month: string, lines: any[], status: 'draft' | 'committed' = 'committed') => {
      const BankStatement = (await import('./models/BankStatement')).default
      return BankStatement.create({ orgId, month, accountLabel: `A-${month}-${status}`, status, uploadedBy: 'u', lines })
    }
    const debit = (categoryKey: string | null, amount: number, day = 10) =>
      ({ date: new Date(`2026-08-${String(day).padStart(2, '0')}`), direction: 'out', amount, categoryKey, categoryLabel: categoryKey ?? '', counterparty: 'X' })
    const expense = async (categoryKey: string, amount: number, day = 10) => {
      const Expense = (await import('./models/Expense')).default
      return Expense.create({ orgId, loggedBy: 'u', createdBy: 'u', status: 'verified',
        lines: [{ categoryKey, categoryLabel: categoryKey, amount, expenseDate: new Date(`2026-08-${String(day).padStart(2, '0')}`) }] })
    }
    const setCats = () => Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': CATS } })
    const report = async (month = '2026-08') => {
      const { computePnlReport } = await import('./services/pnl')
      return computePnlReport(orgId, month, null, new Date('2026-09-05T00:00:00Z'))
    }

    test('no committed statement → nothing computed, and the report says so', async () => {
      await seedTwoChannel(); await setCats()
      await expense('outward_logistics', 500)
      await stmt('2026-08', [debit('outward_logistics', 9000)], 'draft')   // draft is NOT ground truth
      const rep = await report()
      expect(rep.unlogged.statementsFound).toBe(0)
      expect(rep.unlogged.rows).toEqual([])
      expect(rep.unlogged.total).toBe(0)
      expect(rep.unlogged.applied).toBe(false)
      expect(line(rep, 'outward_logistics').combined).toBe(500)            // logged expense only
    })

    test('shortfall is computed but NOT applied until the month is opted in', async () => {
      await seedTwoChannel(); await setCats()
      await expense('outward_logistics', 2000)
      await stmt('2026-08', [debit('outward_logistics', 5000), debit('outward_logistics', 3000)])
      const off = await report()
      expect(off.unlogged.statementsFound).toBe(1)
      expect(off.unlogged.total).toBe(6000)                                 // 8000 bank − 2000 logged
      expect(off.unlogged.rows[0]).toMatchObject({ categoryKey: 'outward_logistics', bankTotal: 8000, loggedTotal: 2000, adjustment: 6000, misLine: 'outward_logistics' })
      expect(line(off, 'outward_logistics').combined).toBe(2000)            // untouched while off

      const { setUnloggedApplied } = await import('./services/misOverride')
      await setUnloggedApplied(orgId, '2026-08', true, 'u')
      const on = await report()
      expect(on.unlogged.applied).toBe(true)
      expect(on.unlogged.total).toBe(6000)                                  // still disclosed
      expect(line(on, 'outward_logistics').combined).toBe(8000)             // now folded in
      // and back-propagated to channels by revenue share (G1 dispatches 2x G2)
      expect(line(on, 'outward_logistics').cells.G1).toBe(Math.round(8000 * 2 / 3))
      expect(line(on, 'outward_logistics').cells.G2).toBe(Math.round(8000 * 1 / 3))
    })

    test('nets signed: the statement is authoritative for every category it covers', async () => {
      await seedTwoChannel(); await setCats()
      await expense('electricity', 9000)                                    // + seed's 1000 = 10000 logged
      await expense('outward_logistics', 1000)
      await stmt('2026-08', [debit('electricity', 1000), debit('outward_logistics', 4000)])
      const { setUnloggedApplied } = await import('./services/misOverride')
      await setUnloggedApplied(orgId, '2026-08', true, 'u')
      const rep = await report()
      const row = (k: string) => rep.unlogged.rows.find((r: any) => r.categoryKey === k)!
      expect(row('outward_logistics').adjustment).toBe(3000)                 // 4000 bank − 1000 logged
      expect(row('electricity').adjustment).toBe(-9000)                      // 1000 bank − 10000 logged
      expect(rep.unlogged.total).toBe(-6000)
      // each covered category resolves to its BANK total — that is the whole rule
      expect(line(rep, 'outward_logistics').combined).toBe(4000)
      expect(line(rep, 'electricity').combined).toBe(1000)
    })

    test('a negative adjustment can never drive a pool below zero', async () => {
      await seedTwoChannel(); await setCats()
      // two categories share sga_others; one is covered by the statement, one is not
      await expense('consumables', 3000)
      await stmt('2026-08', [debit('consumables', 200)])
      const { setUnloggedApplied } = await import('./services/misOverride')
      await setUnloggedApplied(orgId, '2026-08', true, 'u')
      const rep = await report()
      expect(rep.unlogged.total).toBe(-2800)
      expect(line(rep, 'sga_others').combined).toBe(200)                     // bank total, not negative
      expect(line(rep, 'sga_others').combined).toBeGreaterThanOrEqual(0)
    })

    test("categories whose misLine is 'excluded' are ignored — raw materials are costed on dispatch", async () => {
      await seedTwoChannel(); await setCats()
      await stmt('2026-08', [debit('raw_materials', 500000), debit(null, 40000)])   // huge debit + untagged
      const { setUnloggedApplied } = await import('./services/misOverride')
      await setUnloggedApplied(orgId, '2026-08', true, 'u')
      const rep = await report()
      // The raw-material debit stays out; the untagged one is counted under Others (Tahsin 2026-11-04).
      expect(rep.unlogged.rows.map((r: any) => [r.categoryKey, r.misLine, r.adjustment])).toEqual([['__untagged__', 'sga_others', 40000]])
      expect(rep.unlogged.total).toBe(40000)
      expect(line(rep, 'raw_material').combined).toBe(Math.round(300 * 40 / 0.9))       // unchanged: yield-costed
    })

    test('reimbursements count from the bank payment; the claim only picks the line', async () => {
      await seedTwoChannel(); await setCats()
      await Organization.updateOne({ slug: orgId }, { $push: { 'settings.expenseCategories': { key: 'reimbursement', label: 'Reimbursement', costType: 'excluded', misLine: 'excluded', usableFor: ['expense'], active: true } } })
      const ReimbursementClaim = (await import('./models/ReimbursementClaim')).default
      const claim = (total: number, lines: [string, number][], status: 'paid' | 'approved' = 'paid') => ReimbursementClaim.create({ orgId, submittedBy: 'u', submittedByName: 'Sonu', createdBy: 'u', status, total, createdAt: new Date('2026-08-08'),
        lines: lines.map(([categoryKey, amount]) => ({ categoryKey, categoryLabel: categoryKey, amount, expenseDate: new Date('2026-08-08') })) })
      await claim(2500, [['consumables', 2000], ['raw_materials', 500]]); await claim(300, [['outward_logistics', 300]])
      await claim(999, [['consumables', 999]], 'approved')                   // not paid out yet → no cost yet
      const pay = (description: string, amount: number, day = 10) => ({ ...debit('reimbursement', amount, day), description })
      await stmt('2026-08', [debit('consumables', 3000), pay('NEFT-SONU YADHAV-CMS3172651082001', 2800), pay('UPI/RAJA MANI/ICIC/40587/Payment', 700), pay('NEFT-SONU YADHAV-CMS3172651082002', 300, 20)])
      const { setUnloggedApplied } = await import('./services/misOverride')
      await setUnloggedApplied(orgId, '2026-08', true, 'u')
      const rep = await report()
      expect(line(rep, 'sga_others').combined).toBe(3000 + 2000 + 700 + 300) // shop spend + claim part + no claim + repeat payment
      expect(line(rep, 'outward_logistics').combined).toBe(300)
      expect(rep.reimbursements.total).toBe(3800)                            // the 500 of raw materials is costed on dispatch
      expect(rep.reimbursements.noClaim).toEqual([{ date: '2026-08-10', payee: 'RAJA MANI', amount: 700 }, { date: '2026-08-20', payee: 'SONU YADHAV', amount: 300 }])
      expect(rep.staffPay.rows).toEqual([])                                  // and not staff cost
    })

    test('only the reported month is compared — an adjacent statement never leaks in', async () => {
      await seedTwoChannel(); await setCats()
      await stmt('2026-07', [debit('outward_logistics', 70000)])
      await stmt('2026-08', [debit('outward_logistics', 4000)])
      await expense('outward_logistics', 1000)
      const rep = await report('2026-08')
      expect(rep.unlogged.statementsFound).toBe(1)
      expect(rep.unlogged.total).toBe(3000)
    })
  })

})
