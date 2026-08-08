import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import Organization from './models/Organization'
import {
  complianceDigestContent, hasComplianceDigestContent, complianceDigestSweep, claimComplianceDigestDay,
  type ComplianceDigestData,
} from './services/complianceDigest'
import { makeOrg } from './test/http'

const dayMs = 24 * 3600 * 1000

beforeAll(async () => { await connectDB() })

const empty: ComplianceDigestData = { overdue: [], failed: [], staleAwaiting: [] }
const withOverdue: ComplianceDigestData = {
  overdue: [{ scheduleId: 's1', label: 'Daily wipe', type: 'hygiene', who: 'Bob', frequency: 'daily', overdueDays: 3 }],
  failed: [{ logId: 'l1', label: 'Sifter clean', who: 'Ann', state: 'failed', ageHours: 30, reason: 'residue found' }],
  staleAwaiting: [{ logId: 'l2', label: 'Pest check', who: 'Cara → supervisor', state: 'awaiting', ageHours: 48 }],
}

describe('compliance digest content', () => {
  it('is silent when there is nothing to report', () => {
    expect(hasComplianceDigestContent(empty)).toBe(false)
    expect(hasComplianceDigestContent(withOverdue)).toBe(true)
  })

  it('builds a subject that names each non-empty bucket', () => {
    const { subject } = complianceDigestContent('MillStory', withOverdue, 'https://app/x')
    expect(subject).toContain('1 overdue')
    expect(subject).toContain('1 failed')
    expect(subject).toContain('1 unverified')
    expect(subject).toContain('MillStory')
  })

  it('surfaces the who + reason in the body so the email is not a dead-end', () => {
    const { html, text } = complianceDigestContent('MillStory', withOverdue, 'https://app/x')
    expect(html).toContain('Daily wipe')
    expect(html).toContain('Bob')
    expect(html).toContain('residue found')  // the failure reason, inline
    expect(text).toContain('Sifter clean — residue found · Ann')
  })
})

describe('compliance digest sweep', () => {
  beforeEach(async () => { await makeOrg() })  // keep the harness fresh; each test makes its own org too

  it('reports overdue schedules but does not send without recipients', async () => {
    const ORG = await makeOrg()
    await ComplianceSchedule.create({
      orgId: ORG, type: 'hygiene', title: 'Overdue clean', frequency: 'daily', createdBy: 'mgr',
      assignedTo: 'u1', assignedToName: 'Ann', nextDueAt: new Date(Date.now() - 2 * dayMs),
    })
    const r = await complianceDigestSweep(ORG)
    expect(r.overdue).toBe(1)
    expect(r.sent).toBe(false)  // no User rows in this org → no recipients → best-effort no-op
  })

  it('a clean org reports nothing and never claims the day', async () => {
    const ORG = await makeOrg()
    const r = await complianceDigestSweep(ORG)
    expect(r.overdue).toBe(0)
    expect(r.sent).toBe(false)
    const org: any = await Organization.findOne({ slug: ORG }).lean()
    expect(org?.settings?.lastComplianceDigestOn).toBeUndefined()  // a quiet day must not burn the claim
  })

  it('claimComplianceDigestDay is a one-shot per org per day', async () => {
    const ORG = await makeOrg()
    expect(await claimComplianceDigestDay(ORG, '2026-08-08')).toBe(true)
    expect(await claimComplianceDigestDay(ORG, '2026-08-08')).toBe(false)  // second claim same day loses
    expect(await claimComplianceDigestDay(ORG, '2026-08-09')).toBe(true)   // next day is a fresh claim
  })
})
