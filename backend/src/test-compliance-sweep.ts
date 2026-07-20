import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import SystemFlag from './models/SystemFlag'
import User from './models/User'
import { complianceOverdueSweep } from './services/complianceSweep'
import { istStartOfToday } from './services/compliance'
import { makeOrg } from './test/http'

const dayMs = 24 * 3600 * 1000
let ORG = ''

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  await User.create({
    orgId: ORG, firebaseUid: 'sweep-packer', email: 'p@x.test', displayName: 'Sweep Packer',
    roles: ['packer'], isActive: true,
  })
})

describe('sweep raises a NAMED alarm per skipped item, not one count', () => {
  it('an overdue individually-assigned schedule raises compliance_fail naming the person', async () => {
    await ComplianceSchedule.create({
      orgId: ORG, type: 'hygiene', title: 'Skipped clean', frequency: 'daily',
      assignedTo: 'sweep-packer', assignedToName: 'Sweep Packer',
      nextDueAt: new Date(istStartOfToday().getTime() - 2 * dayMs), createdBy: 'seed',
    })
    const r = await complianceOverdueSweep(ORG)
    expect(r.overdue).toBeGreaterThanOrEqual(1)

    const flags = await SystemFlag.find({ orgId: ORG, type: 'compliance_fail', status: 'open' }).lean()
    expect(flags.length).toBeGreaterThanOrEqual(1)
    expect(flags.some((f: any) => f.message.includes('Sweep Packer'))).toBe(true)
    // The consolidated warning must NOT also fire — one condition, one alarm.
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_overdue', status: 'open' })).toBe(0)
  })

  // Same-day re-runs are a weak test of idempotency — the day-key collapses trivially within one IST
  // day even with the old per-day dedup key. A chronically-missed schedule must collapse to ONE open
  // flag across days too, so drive the sweep with explicit `now` values 24h apart.
  it('is idempotent across days — a still-overdue item does not spawn a new alarm the next night', async () => {
    const org = await makeOrg()
    await User.create({
      orgId: org, firebaseUid: 'cross-day-packer', email: 'cd@x.test', displayName: 'Cross Day Packer',
      roles: ['packer'], isActive: true,
    })
    const day1 = new Date('2026-01-10T16:00:00.000Z') // daytime IST, well clear of midnight edges
    await ComplianceSchedule.create({
      orgId: org, type: 'hygiene', title: 'Chronically skipped clean', frequency: 'daily',
      assignedTo: 'cross-day-packer', assignedToName: 'Cross Day Packer',
      nextDueAt: new Date(day1.getTime() - 3 * dayMs), createdBy: 'seed',
    })

    await complianceOverdueSweep(org, day1)
    const day2 = new Date(day1.getTime() + dayMs) // next night's cron run — still overdue, never fixed
    await complianceOverdueSweep(org, day2)

    const flags = await SystemFlag.find({ orgId: org, type: 'compliance_fail', status: 'open' }).lean()
    expect(flags.length).toBe(1)
  })

  it('resolves the flag once the underlying schedule is no longer overdue', async () => {
    const org = await makeOrg()
    await User.create({
      orgId: org, firebaseUid: 'fixed-packer', email: 'fx@x.test', displayName: 'Fixed Packer',
      roles: ['packer'], isActive: true,
    })
    const schedule = await ComplianceSchedule.create({
      orgId: org, type: 'hygiene', title: 'Now-fixed clean', frequency: 'daily',
      assignedTo: 'fixed-packer', assignedToName: 'Fixed Packer',
      nextDueAt: new Date(istStartOfToday().getTime() - 2 * dayMs), createdBy: 'seed',
    })
    await complianceOverdueSweep(org)
    const before = await SystemFlag.findOne({ orgId: org, type: 'compliance_fail', 'payload.key': `${schedule._id}|fixed-packer` }).lean()
    expect(before?.status).toBe('open')

    // Simulate the worker doing the work: the schedule's next-due date moves into the future.
    await ComplianceSchedule.updateOne({ _id: schedule._id }, { nextDueAt: new Date(Date.now() + dayMs) })
    await complianceOverdueSweep(org)

    const after = await SystemFlag.findOne({ orgId: org, type: 'compliance_fail', 'payload.key': `${schedule._id}|fixed-packer` }).lean()
    expect(after?.status).toBe('resolved')
  })

  it('a recurrence after resolution mints a fresh flag, not a silent reopen of the old one', async () => {
    const org = await makeOrg()
    await User.create({
      orgId: org, firebaseUid: 'recur-packer', email: 'rc@x.test', displayName: 'Recur Packer',
      roles: ['packer'], isActive: true,
    })
    const schedule = await ComplianceSchedule.create({
      orgId: org, type: 'hygiene', title: 'Weekly sifter clean', frequency: 'daily',
      assignedTo: 'recur-packer', assignedToName: 'Recur Packer',
      nextDueAt: new Date(istStartOfToday().getTime() - 2 * dayMs), createdBy: 'seed',
    })

    // Night 1: skipped — flag raised.
    await complianceOverdueSweep(org)
    const first = await SystemFlag.findOne({ orgId: org, type: 'compliance_fail', 'payload.key': `${schedule._id}|recur-packer` }).lean()
    expect(first?.status).toBe('open')

    // Worker does the work: next-due moves into the future, next sweep resolves it.
    await ComplianceSchedule.updateOne({ _id: schedule._id }, { nextDueAt: new Date(Date.now() + dayMs) })
    await complianceOverdueSweep(org)
    const resolved = await SystemFlag.findById(first!._id).lean()
    expect(resolved?.status).toBe('resolved')

    // A week later the same schedule is skipped again — this is a RECURRENCE, not a continuation.
    await ComplianceSchedule.updateOne({ _id: schedule._id }, { nextDueAt: new Date(Date.now() - 2 * dayMs) })
    await complianceOverdueSweep(org)

    const reopened = await SystemFlag.findOne({
      orgId: org, type: 'compliance_fail', 'payload.key': `${schedule._id}|recur-packer`, status: 'open',
    }).lean()
    expect(reopened).toBeTruthy()
    // Must be a DIFFERENT document from the one that was resolved — same _id would mean the announcer
    // (which dedupes by _id) and the board's age/sort (keyed by createdAt) both silently miss the repeat.
    expect(String(reopened!._id)).not.toBe(String(first!._id))
    expect(new Date(reopened!.createdAt as any).getTime()).toBeGreaterThan(new Date(first!.createdAt as any).getTime())

    // The old flag must stay resolved — never flipped back open by the recurrence.
    const stillResolved = await SystemFlag.findById(first!._id).lean()
    expect(stillResolved?.status).toBe('resolved')
  })

  it('a problem overdue across consecutive nights keeps updating the SAME open flag', async () => {
    const org = await makeOrg()
    await User.create({
      orgId: org, firebaseUid: 'ongoing-packer', email: 'og@x.test', displayName: 'Ongoing Packer',
      roles: ['packer'], isActive: true,
    })
    const day1 = new Date('2026-02-10T16:00:00.000Z')
    await ComplianceSchedule.create({
      orgId: org, type: 'hygiene', title: 'Still-skipped clean', frequency: 'daily',
      assignedTo: 'ongoing-packer', assignedToName: 'Ongoing Packer',
      nextDueAt: new Date(day1.getTime() - 3 * dayMs), createdBy: 'seed',
    })

    await complianceOverdueSweep(org, day1)
    const afterDay1 = await SystemFlag.findOne({ orgId: org, type: 'compliance_fail', status: 'open' }).lean()
    expect(afterDay1).toBeTruthy()

    const day2 = new Date(day1.getTime() + dayMs)
    await complianceOverdueSweep(org, day2)
    const day3 = new Date(day1.getTime() + 2 * dayMs)
    await complianceOverdueSweep(org, day3)

    const openFlags = await SystemFlag.find({ orgId: org, type: 'compliance_fail', status: 'open' }).lean()
    expect(openFlags.length).toBe(1)
    expect(String(openFlags[0]._id)).toBe(String(afterDay1!._id))
  })

  it('resolve pass never touches an unrelated flag — other type or other org', async () => {
    const orgA = await makeOrg()
    const orgB = await makeOrg()
    await User.create({
      orgId: orgA, firebaseUid: 'scope-packer', email: 'sc@x.test', displayName: 'Scope Packer',
      roles: ['packer'], isActive: true,
    })
    // An unrelated flag TYPE in orgA that the sweep must never touch.
    const otherType: any = await SystemFlag.create({
      orgId: orgA, type: 'low_stock', source: 'stock', severity: 'warning',
      message: 'unrelated', status: 'open', payload: { key: 'not-mine' },
    })
    // A compliance_fail flag in a DIFFERENT org, for a schedule that doesn't exist there — if scoping
    // leaked, this would look "not live" and get resolved by orgA's sweep.
    const otherOrgFlag: any = await SystemFlag.create({
      orgId: orgB, type: 'compliance_fail', source: 'compliance', severity: 'warning',
      message: 'other org', status: 'open', payload: { key: 'someschedule|someuid' },
    })
    // routes/compliance.ts also emits `compliance_fail` directly on an immediate verify failure —
    // same orgId, same type, same source, but no payload.key (it isn't sweep-keyed). The resolve
    // pass must not treat "no key" as "not live" and close a live quality alarm.
    const directRouteFlag: any = await SystemFlag.create({
      orgId: orgA, type: 'compliance_fail', source: 'compliance', severity: 'warning',
      message: 'failed verification', status: 'open', payload: { logId: 'somelog', performedBy: 'someone', attempt: 1 },
    })

    await complianceOverdueSweep(orgA)

    const stillOpenType = await SystemFlag.findById(otherType._id).lean()
    const stillOpenOrg = await SystemFlag.findById(otherOrgFlag._id).lean()
    const stillOpenDirect = await SystemFlag.findById(directRouteFlag._id).lean()
    expect(stillOpenType?.status).toBe('open')
    expect(stillOpenOrg?.status).toBe('open')
    expect(stillOpenDirect?.status).toBe('open')
  })

  it('flags an entry left awaiting verification for more than a day', async () => {
    await ComplianceLog.create({
      orgId: ORG, type: 'hygiene', target: 'Stale zone', performedAt: new Date(Date.now() - 2 * dayMs),
      performedBy: 'sweep-packer', performedByName: 'Sweep Packer', createdBy: 'sweep-packer',
      requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const r = await complianceOverdueSweep(ORG)
    expect(r.unverified).toBeGreaterThanOrEqual(1)
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_unverified', status: 'open' })).toBeGreaterThanOrEqual(1)
  })

  it('does NOT flag an entry awaiting verification for only an hour', async () => {
    const org2 = await makeOrg()
    await ComplianceLog.create({
      orgId: org2, type: 'hygiene', target: 'Fresh', performedAt: new Date(Date.now() - 3600 * 1000),
      performedBy: 'x', createdBy: 'x', requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const r = await complianceOverdueSweep(org2)
    expect(r.unverified).toBe(0)
  })

  it('flags work that has failed twice — that is a training or equipment problem', async () => {
    const org3 = await makeOrg()
    await ComplianceLog.create({
      orgId: org3, type: 'hygiene', target: 'Repeat zone', performedAt: new Date(),
      performedBy: 'y', performedByName: 'Repeat Worker', createdBy: 'y',
      requiresVerify: true, verifyState: 'failed', failReason: 'again', attempt: 2,
    })
    const r = await complianceOverdueSweep(org3)
    expect(r.repeatFails).toBeGreaterThanOrEqual(1)
    expect(await SystemFlag.countDocuments({ orgId: org3, type: 'compliance_repeat_fail', status: 'open' })).toBeGreaterThanOrEqual(1)
  })

  // I2: a failed log is never mutated, so `verifyState: 'failed'` stays true even after the worker
  // redoes it and it passes. Without a successor check, `repeats` never shrinks: the alarm re-mints
  // nightly forever, even long after the problem was fixed.
  it('a repeat failure that has been redone stops alarming, and any open alarm for it resolves', async () => {
    const org4 = await makeOrg()
    const failedLog: any = await ComplianceLog.create({
      orgId: org4, type: 'hygiene', target: 'Redone repeat zone', performedAt: new Date(),
      performedBy: 'z', performedByName: 'Redone Worker', createdBy: 'z',
      requiresVerify: true, verifyState: 'failed', failReason: 'again', attempt: 2,
    })
    const r1 = await complianceOverdueSweep(org4)
    expect(r1.repeatFails).toBe(1)
    const before = await SystemFlag.findOne({ orgId: org4, type: 'compliance_repeat_fail', status: 'open' }).lean()
    expect(before).toBeTruthy()

    // The worker redoes the work — a successor log now points back at the failed one.
    await ComplianceLog.create({
      orgId: org4, type: 'hygiene', target: 'Redone repeat zone', performedAt: new Date(),
      performedBy: 'z', performedByName: 'Redone Worker', createdBy: 'z',
      verifyState: 'awaiting', requiresVerify: true, attempt: 3, reworkOfLogId: failedLog._id,
    })

    const r2 = await complianceOverdueSweep(org4)
    expect(r2.repeatFails).toBe(0)
    const after = await SystemFlag.findById(before!._id).lean()
    expect(after?.status).toBe('resolved')
  })

  // T12: an acknowledged flag whose condition clears must resolve too — 'acknowledged' means "seen",
  // not "stop telling me when this is actually fixed".
  it('an acknowledged flag resolves once its condition clears', async () => {
    const org5 = await makeOrg()
    await User.create({
      orgId: org5, firebaseUid: 'ack-packer', email: 'ack@x.test', displayName: 'Ack Packer',
      roles: ['packer'], isActive: true,
    })
    const schedule = await ComplianceSchedule.create({
      orgId: org5, type: 'hygiene', title: 'Ack-then-fixed clean', frequency: 'daily',
      assignedTo: 'ack-packer', assignedToName: 'Ack Packer',
      nextDueAt: new Date(istStartOfToday().getTime() - 2 * dayMs), createdBy: 'seed',
    })
    await complianceOverdueSweep(org5)
    const flag: any = await SystemFlag.findOne({ orgId: org5, type: 'compliance_fail', 'payload.key': `${schedule._id}|ack-packer` })
    expect(flag).toBeTruthy()

    // A manager acknowledges it — seen, being handled, but not yet fixed.
    flag.set({ status: 'acknowledged' })
    await flag.save()

    // Condition persists — an acknowledged flag must stay acknowledged, not get silently reopened or
    // duplicated by the next sweep run.
    await complianceOverdueSweep(org5)
    const stillAck = await SystemFlag.findById(flag._id).lean()
    expect(stillAck?.status).toBe('acknowledged')
    expect(await SystemFlag.countDocuments({ orgId: org5, type: 'compliance_fail', 'payload.key': `${schedule._id}|ack-packer` })).toBe(1)

    // The worker does the work: next-due moves into the future — condition clears.
    await ComplianceSchedule.updateOne({ _id: schedule._id }, { nextDueAt: new Date(Date.now() + dayMs) })
    await complianceOverdueSweep(org5)
    const resolved = await SystemFlag.findById(flag._id).lean()
    expect(resolved?.status).toBe('resolved')
  })
})
