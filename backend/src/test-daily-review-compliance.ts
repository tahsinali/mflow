import { beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceLog from './models/ComplianceLog'
import { computeDailyReview } from './services/dailyReview'
import { makeOrg } from './test/http'

let ORG = ''

// beforeEach, not beforeAll: the global afterEach wipes all collections, so fixtures created in
// beforeAll would only exist for the very first test in this file.
beforeEach(async () => {
  await connectDB()
  ORG = await makeOrg()
  await ComplianceLog.create([
    { orgId: ORG, type: 'hygiene', target: 'A', performedAt: new Date(), performedBy: 'u', createdBy: 'u',
      requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor' },
    { orgId: ORG, type: 'hygiene', target: 'B', performedAt: new Date(), performedBy: 'u', createdBy: 'u',
      requiresVerify: true, verifyState: 'failed', failReason: 'x' },
  ])
})

describe('Daily Review carries a compliance tile', () => {
  it('is present WITHOUT the value gate — compliance is not money', async () => {
    const payload = await computeDailyReview(ORG, { includeValue: false })
    expect(payload.compliance).toBeTruthy()
    expect(payload.compliance!.awaiting).toBeGreaterThanOrEqual(1)
    expect(payload.compliance!.failed).toBeGreaterThanOrEqual(1)
  })
})
