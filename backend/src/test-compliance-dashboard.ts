import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceLog from './models/ComplianceLog'
import { complianceSummary, attentionRows } from './services/complianceDashboard'
import { makeOrg } from './test/http'

const dayMs = 24 * 3600 * 1000
let ORG = ''
const from = new Date(Date.now() - 7 * dayMs)
const to = new Date(Date.now() + dayMs)

beforeAll(async () => {
  await connectDB()
})

// The global test harness (src/test/setup.ts) wipes every collection in afterEach, so fixture data
// must be (re)created before EACH test, not once in beforeAll — otherwise only the first test in this
// file would see any rows. Fresh org per test too, so runs never collide.
beforeEach(async () => {
  ORG = await makeOrg()
  const base = { orgId: ORG, type: 'hygiene' as const, createdBy: 'u1', performedBy: 'u1', performedByName: 'Worker One' }
  await ComplianceLog.create([
    { ...base, target: 'A', performedAt: new Date(), verifyState: 'passed', requiresVerify: true },
    { ...base, target: 'B', performedAt: new Date(), verifyState: 'not_required' },
    { ...base, target: 'C', performedAt: new Date(Date.now() - 2 * dayMs), verifyState: 'awaiting', requiresVerify: true, verifyRole: 'supervisor' },
    { ...base, target: 'D', performedAt: new Date(), verifyState: 'failed', failReason: 'x', attempt: 2, requiresVerify: true },
    { ...base, target: 'E', performedAt: new Date(), isIncident: true, incident: { urgency: 'attention', location: 'E' } },
  ])
})

describe('compliance dashboard aggregation', () => {
  it('counts done, awaiting, failed and incidents within the window', async () => {
    const s = await complianceSummary(ORG, from, to)
    expect(s.doneCount).toBe(2)        // passed + not_required
    expect(s.awaiting).toBe(1)
    expect(s.failed).toBe(1)
    expect(s.repeatFailed).toBe(1)     // attempt >= 2
    expect(s.incidents.total).toBe(1)
    expect(s.incidents.byType.hygiene).toBe(1)
  })

  it('excludes work outside the window', async () => {
    const narrow = new Date(Date.now() - 3600 * 1000)
    const s = await complianceSummary(ORG, narrow, to)
    expect(s.awaiting).toBe(0)         // the awaiting entry is 2 days old
  })

  it('sorts the attention list oldest first — age is the problem, not the count', async () => {
    const rows = await attentionRows(ORG, new Date())
    expect(rows.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].ageHours).toBeGreaterThanOrEqual(rows[i].ageHours)
  })
})
