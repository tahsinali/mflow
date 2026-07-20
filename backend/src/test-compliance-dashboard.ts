import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceLog from './models/ComplianceLog'
import { complianceSummary, attentionRows, byPerson } from './services/complianceDashboard'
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

  // Incidents route through the same verify ladder as scheduled work (routes/compliance.ts forces
  // requiresVerify=true for incidents), so an unactioned or failed incident is real, meaningful state —
  // only the 'not_required' default (no ladder entered) is the spurious double-count case.
  it('counts an awaiting incident in summary.awaiting and incidents.total, not doneCount', async () => {
    await ComplianceLog.create({
      orgId: ORG, type: 'hygiene', createdBy: 'u1', performedBy: 'u1', performedByName: 'Worker One',
      target: 'F', performedAt: new Date(), isIncident: true, incident: { urgency: 'attention', location: 'F' },
      requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const s = await complianceSummary(ORG, from, to)
    expect(s.awaiting).toBe(2)          // fixture C + this new awaiting incident
    expect(s.incidents.total).toBe(2)   // fixture E + this new incident
    expect(s.doneCount).toBe(2)         // unchanged: passed + not_required only
  })

  it('counts a failed incident in summary.failed and incidents.total, not doneCount', async () => {
    await ComplianceLog.create({
      orgId: ORG, type: 'hygiene', createdBy: 'u1', performedBy: 'u1', performedByName: 'Worker One',
      target: 'G', performedAt: new Date(), isIncident: true, incident: { urgency: 'attention', location: 'G' },
      requiresVerify: true, verifyState: 'failed', failReason: 'unresolved', attempt: 1,
    })
    const s = await complianceSummary(ORG, from, to)
    expect(s.failed).toBe(2)            // fixture D + this new failed incident
    expect(s.incidents.total).toBe(2)   // fixture E + this new incident
    expect(s.doneCount).toBe(2)         // unchanged: passed + not_required only
  })

  // Original double-count regression: an incident that never entered the verify ladder defaults
  // verifyState to 'not_required' (schema default) — that must count as an incident only, never as done.
  it('counts a not_required incident only in incidents.total, never in doneCount', async () => {
    const s = await complianceSummary(ORG, from, to)
    expect(s.incidents.total).toBe(1)   // fixture E: isIncident + verifyState 'not_required'
    expect(s.doneCount).toBe(2)         // fixture A (passed) + B (not_required, non-incident) only
  })

  // I1: a log from before this feature shipped has NO verifyState field at all. `.lean()`/aggregate
  // reads never apply the mongoose schema default, so it comes back `undefined`, not 'not_required'.
  // `collection.insertOne` bypasses the model (and its default) to genuinely omit the field — a
  // normal `ComplianceLog.create()` would populate it and defeat the point of this test.
  it('a legacy log with no verifyState field counts as done, and does not inflate that person\'s awaiting count', async () => {
    await ComplianceLog.collection.insertOne({
      orgId: ORG, type: 'hygiene', performedAt: new Date(), performedBy: 'legacy-1',
      performedByName: 'Legacy Worker', createdBy: 'legacy-1', isIncident: false,
      // verifyState intentionally absent.
    } as any)

    const s = await complianceSummary(ORG, from, to)
    expect(s.doneCount).toBe(3)   // fixture A + B + this legacy log

    const people = await byPerson(ORG, from, to)
    const legacy = people.find((p: any) => p.uid === 'legacy-1')
    expect(legacy).toBeTruthy()
    expect(legacy!.done).toBe(1)
    expect(legacy!.awaiting).toBe(0)   // must NOT read as "assigned but not done"
  })
})

// I2/I3: a failed log is never mutated — `verifyState: 'failed'` stays true even once the worker has
// redone the work and it passed. Both attentionRows and the sweep's repeat-failure alarm must treat a
// REDONE failure as closed, not as a live problem, or they never shrink and the alarm never resolves.
describe('a redone failure drops out of the attention panel', () => {
  it('a failure with a successor log does not appear in attentionRows', async () => {
    const original: any = await ComplianceLog.findOne({ orgId: ORG, target: 'D' }).lean()
    expect(original).toBeTruthy()
    await ComplianceLog.create({
      orgId: ORG, type: 'hygiene', target: 'D', performedAt: new Date(), createdBy: 'u1', performedBy: 'u1',
      performedByName: 'Worker One', verifyState: 'awaiting', requiresVerify: true, attempt: 3,
      reworkOfLogId: original._id,
    })
    const rows = await attentionRows(ORG, new Date())
    expect(rows.some(r => r.logId === String(original._id))).toBe(false)
  })
})
