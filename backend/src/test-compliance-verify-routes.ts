import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import { istStartOfToday } from './services/compliance'
import { as, expectDenied, makeOrg } from './test/http'

async function makeSchedule(orgId: string, overrides: Record<string, unknown> = {}) {
  return ComplianceSchedule.create({
    orgId, type: 'hygiene', title: 'Daily clean', frequency: 'daily',
    nextDueAt: istStartOfToday(), createdBy: 'seed', ...overrides,
  })
}

let ORG = ''
let packer: any, sup: any, sup2: any, ops: any

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  packer = { roles: ['packer'], orgId: ORG, uid: 'packer-1' }
  sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }
  sup2 = { roles: ['supervisor'], orgId: ORG, uid: 'sup-2' }
  ops = { roles: ['ops_manager'], orgId: ORG, uid: 'ops-1' }
})

describe('log creation snapshots the verification requirement', () => {
  it('a schedule requiring verification parks the log awaiting the supervisor', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.requiresVerify).toBe(true)
    expect(log.verifyState).toBe('awaiting')
    expect(log.verifyRole).toBe('supervisor')
    expect(log.attempt).toBe(1)
  })

  it('a schedule NOT requiring verification is complete on record', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: false })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('not_required')
    expect(log.verifyRole).toBe('')
  })

  it('a supervisor completing their own schedule escalates to the ops manager', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyRole).toBe('ops_manager')
  })

  it('the worker cannot set the verification state from the request', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true })
    await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: sch._id, verifyState: 'passed', verifyRole: '', attempt: 99 })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('awaiting')   // NOT 'passed'
    expect(log.attempt).toBe(1)                // NOT 99
  })
})

async function loggedByPacker(orgId: string) {
  const sch = await makeSchedule(orgId, { assignedTo: 'packer-1', requiresVerify: true, title: `V-${Date.now()}` })
  await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
  return ComplianceLog.findOne({ scheduleId: sch._id })
}

describe('verification decisions', () => {
  it('a supervisor passes an entry and it is stamped with who and when', async () => {
    const log: any = await loggedByPacker(ORG)
    const res = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' })
    expect(res.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('passed')
    expect(after.verifiedBy).toBe('sup-1')
    expect(after.verifiedAt).toBeTruthy()
  })

  it('a fail REQUIRES a reason — it is the worker rework instruction', async () => {
    const log: any = await loggedByPacker(ORG)
    const bad = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'fail' })
    expect(bad.status).toBe(400)
    const still: any = await ComplianceLog.findById(log._id).lean()
    expect(still.verifyState).toBe('awaiting')   // unchanged

    const ok = await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Under the conveyor still had spillage.' })
    expect(ok.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('failed')
    expect(after.failReason).toBe('Under the conveyor still had spillage.')
  })

  it('NOBODY verifies their own work, however senior', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true, title: 'own work' })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id })
    expectDenied(await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
  })

  it('only the role the ladder named may verify', async () => {
    const log: any = await loggedByPacker(ORG)
    // ops_manager is senior, but this entry was routed to a supervisor.
    expectDenied(await as(ops).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
  })

  it('fans out — any supervisor may act, and the database resolves the race', async () => {
    const log: any = await loggedByPacker(ORG)
    // Genuinely concurrent (Promise.all, not two sequential awaits) — the point of this test is that
    // the route's conditional findOneAndUpdate resolves a real race between two in-flight requests.
    // Awaiting the first to completion before issuing the second would only prove that a decision
    // arriving after the log is already resolved gets rejected — sequential idempotency, not
    // concurrency safety. Do NOT "simplify" this back to sequential awaits.
    const [r1, r2] = await Promise.all([
      as(sup2).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }),
      as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }),
    ])
    // Exactly one request wins the race; which one is non-deterministic under real concurrency, so
    // we assert on the pair, not on a fixed winner.
    expect([r1.status, r2.status].sort()).toEqual([200, 409])

    const winnerUid = r1.status === 200 ? 'sup-2' : 'sup-1'
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('passed')
    expect(after.verifiedBy).toBe(winnerUid)   // whichever won is the identity recorded on the log
  })
})

describe('named verifiers override the role ladder', () => {
  it('a schedule naming a verifier routes the log to that person by uid, not the ladder', async () => {
    const sch = await makeSchedule(ORG, {
      assignedTo: 'packer-1', requiresVerify: true,
      verifierUids: ['ops-1'], verifierNames: ['Olivia Ops'],
    })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('awaiting')
    expect(log.verifyRole).toBe('')                 // ladder does NOT apply
    expect(log.verifyUids).toEqual(['ops-1'])
    expect(log.verifyNames).toEqual(['Olivia Ops'])
  })

  it('the named verifier can sign off, and a supervisor the ladder WOULD have named cannot', async () => {
    const sch = await makeSchedule(ORG, {
      assignedTo: 'packer-1', requiresVerify: true, title: 'named-only',
      verifierUids: ['ops-1'], verifierNames: ['Olivia Ops'],
    })
    await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id })
    // A supervisor (the ladder's default target for a packer) was NOT named — must be refused.
    expectDenied(await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
    // The named ops manager signs off fine.
    const ok = await as(ops).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' })
    expect(ok.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('passed')
    expect(after.verifiedBy).toBe('ops-1')
  })

  it('the named verifier sees the entry in their to-verify queue', async () => {
    const sch = await makeSchedule(ORG, {
      assignedTo: 'packer-1', requiresVerify: true, title: `named-queue-${Date.now()}`,
      verifierUids: ['ops-1'], verifierNames: ['Olivia Ops'],
    })
    await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    const q = await as(ops).get('/api/compliance/to-verify')
    expect(q.body.items.map((i: any) => String(i._id))).toContain(String(log._id))
  })

  it('when the performer is the sole named verifier, routing falls back to the ladder (never self-verify)', async () => {
    const sch = await makeSchedule(ORG, {
      assignedTo: 'packer-1', requiresVerify: true, title: 'self-named',
      verifierUids: ['packer-1'], verifierNames: ['Pat Packer'],
    })
    await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyUids).toEqual([])
    expect(log.verifyRole).toBe('supervisor')       // fell back to the packer's ladder target
  })

  it('the worker hint on /mine names the verifier instead of the role', async () => {
    const sch = await makeSchedule(ORG, {
      assignedTo: 'packer-1', requiresVerify: true, title: `hint-${Date.now()}`,
      verifierUids: ['ops-1'], verifierNames: ['Olivia Ops'],
    })
    const mine = await as(packer).get('/api/compliance/mine')
    const item = [...mine.body.overdue, ...mine.body.today].find((s: any) => String(s._id) === String(sch._id))
    expect(item).toBeTruthy()
    expect(item.verifyNamesHint).toEqual(['Olivia Ops'])
    expect(item.verifyRoleHint).toBe('')
  })
})

describe('rework is derived, not stored', () => {
  it('a failed entry appears as rework for the worker who performed it', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Missed the drain.' })

    const mine = await as(packer).get('/api/compliance/mine')
    expect(mine.status).toBe(200)
    const rework = mine.body.rework.map((r: any) => String(r._id))
    expect(rework).toContain(String(log._id))
    expect(mine.body.rework[0].failReason).toBe('Missed the drain.')
  })

  it('redoing the work clears the rework and starts a NEW attempt awaiting verification', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Missed the drain.' })

    const redo = await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: log.scheduleId, reworkOfLogId: String(log._id) })
    expect(redo.status).toBe(200)

    const child: any = await ComplianceLog.findOne({ reworkOfLogId: log._id }).lean()
    expect(child.attempt).toBe(2)
    expect(child.verifyState).toBe('awaiting')

    // The failed log stays in the register forever, but is no longer actionable.
    const mine = await as(packer).get('/api/compliance/mine')
    expect(mine.body.rework.map((r: any) => String(r._id))).not.toContain(String(log._id))
    const original: any = await ComplianceLog.findById(log._id).lean()
    expect(original.verifyState).toBe('failed')
  })

  it('a worker redoes via the schedule /mine attaches to the rework item — exactly what the frontend posts — and it succeeds, non-manager, awaiting re-verification', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Missed the drain.' })

    // The frontend never has scheduleId to hand — LogEntryModal reads `schedule?._id` off the
    // `schedule` prop, which MyCompliancePage sets from `rework[].schedule`. If /mine didn't attach
    // one, this would post `scheduleId: undefined` and 403 (packer, ad-hoc entries are managerial-only).
    const mine = await as(packer).get('/api/compliance/mine')
    const item = mine.body.rework.find((r: any) => String(r._id) === String(log._id))
    expect(item.schedule).toBeTruthy()
    expect(item.schedule._id).toBe(String(log.scheduleId))
    expect(item.schedule.requiresVerify).toBe(true)
    expect(item.schedule.verifyRoleHint).toBe('supervisor')   // packer's ladder target

    const redo = await as(packer).post('/api/compliance/logs')
      .send({ type: item.type, scheduleId: item.schedule._id, reworkOfLogId: item._id })
    expect(redo.status).toBe(200)   // packer is not a manager — this 403'd before the schedule was attached

    const child: any = await ComplianceLog.findById(redo.body.id).lean()
    expect(child.verifyState).toBe('awaiting')   // must loop back for re-verification, not silently pass
    expect(child.verifyRole).toBe('supervisor')
    expect(child.attempt).toBe(2)
  })

  it('another worker does not see my rework', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Redo it.' })
    const other = await as(sup2).get('/api/compliance/mine')
    expect(other.body.rework.map((r: any) => String(r._id))).not.toContain(String(log._id))
  })

  it('the badge counts my rework and the queue waiting on my role', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Redo it.' })

    const workerBadge = await as(packer).get('/api/compliance/badge')
    expect(workerBadge.status).toBe(200)
    expect(workerBadge.body.rework).toBeGreaterThanOrEqual(1)

    await loggedByPacker(ORG)   // a fresh entry now awaiting a supervisor
    const supBadge = await as(sup).get('/api/compliance/badge')
    expect(supBadge.body.toVerify).toBeGreaterThanOrEqual(1)
  })

  it('the rework parent must be MY OWN failed log — not someone else\'s, and not one that merely passed', async () => {
    // sup-2's own failed log, escalated to ops per the ladder (a supervisor's own work escalates up).
    const otherSch = await makeSchedule(ORG, { assignedTo: 'sup-2', requiresVerify: true, title: `V-${Date.now()}-other` })
    await as(sup2).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: otherSch._id })
    const otherLog: any = await ComplianceLog.findOne({ scheduleId: otherSch._id })
    await as(ops).post(`/api/compliance/logs/${otherLog._id}/verify`).send({ decision: 'fail', failReason: 'Not yours.' })

    // packer owns a schedule of their own, but tries to name sup-2's failure as the parent.
    const packerSch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true, title: `V-${Date.now()}-mine` })
    const stolen = await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: packerSch._id, reworkOfLogId: String(otherLog._id) })
    expect(stolen.status).toBe(404)

    // A log that passed has nothing to redo.
    const passLog: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${passLog._id}/verify`).send({ decision: 'pass' })
    const notFailed = await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: passLog.scheduleId, reworkOfLogId: String(passLog._id) })
    expect(notFailed.status).toBe(404)
  })

  it('cannot redo a log that has already been redone', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Redo it.' })
    const first = await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: log.scheduleId, reworkOfLogId: String(log._id) })
    expect(first.status).toBe(200)

    const second = await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: log.scheduleId, reworkOfLogId: String(log._id) })
    expect(second.status).toBe(409)
  })

  // C1 (first trigger): incidents always route through the verify ladder, so a failed one looks
  // exactly like rework unless explicitly excluded — but there is no schedule to attach a redo to,
  // so a naive rework card would 403 forever (managerial ad-hoc branch, no scheduleId/isIncident).
  it('a failed incident produces NO rework — it is a report, not a redo instruction', async () => {
    const reported = await as(packer).post('/api/compliance/logs').send({
      type: 'maintenance', isIncident: true,
      incident: { urgency: 'attention', location: 'Packing hall' },
      notes: 'Bearing squealing.',
    })
    expect(reported.status).toBe(200)
    const incidentLog: any = await ComplianceLog.findOne({ isIncident: true, performedBy: 'packer-1' })
    await as(sup).post(`/api/compliance/logs/${incidentLog._id}/verify`)
      .send({ decision: 'fail', failReason: 'Checked — nothing wrong.' })

    const mine = await as(packer).get('/api/compliance/mine')
    expect(mine.body.rework.map((r: any) => String(r._id))).not.toContain(String(incidentLog._id))
    // Must not just vanish either — the reporter still sees the outcome.
    const seen = mine.body.incidents.find((i: any) => String(i._id) === String(incidentLog._id))
    expect(seen).toBeTruthy()
    expect(seen.verifyState).toBe('failed')
  })

  // C1 (second trigger): the redo used to be authorised by re-checking CURRENT schedule/role
  // ownership, which permanently 403s once the role that made the original log valid is removed.
  it('a worker whose role changes after recording can still complete their rework (no 403)', async () => {
    const sch = await makeSchedule(ORG, { assignedRole: 'packer', requiresVerify: true, title: `V-${Date.now()}-role` })
    const created = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(created.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id, performedBy: 'packer-1' })
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Redo it.' })

    // Same person, but they no longer hold 'packer' — the schedule's role fan-out no longer covers
    // them, yet they are still the owner of the failure they are redoing.
    const demoted = { roles: ['housekeeping'], orgId: ORG, uid: 'packer-1' }
    const redo = await as(demoted).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: String(sch._id), reworkOfLogId: String(log._id) })
    expect(redo.status).toBe(200)

    const child: any = await ComplianceLog.findById(redo.body.id).lean()
    expect(child.verifyState).toBe('awaiting')
    expect(child.attempt).toBe(2)
  })
})

describe('verify queue', () => {
  it('shows a supervisor the work waiting on them, oldest first, never their own', async () => {
    const mine: any = await loggedByPacker(ORG)
    const ownSch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true, title: 'sup own' })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: ownSch._id })

    const res = await as(sup).get('/api/compliance/to-verify')
    expect(res.status).toBe(200)
    const ids = res.body.items.map((i: any) => String(i._id))
    expect(ids).toContain(String(mine._id))

    const ownLog: any = await ComplianceLog.findOne({ scheduleId: ownSch._id }).lean()
    expect(ids).not.toContain(String(ownLog._id))   // own work escalated to ops_manager
  })

  it('a packer has nothing to verify', async () => {
    const res = await as(packer).get('/api/compliance/to-verify')
    expect(res.status).toBe(200)
    expect(res.body.items).toEqual([])
  })
})

describe('incident reporting', () => {
  it('ANY role may report an incident, and it routes up the same ladder', async () => {
    const res = await as(packer).post('/api/compliance/logs').send({
      type: 'maintenance', isIncident: true,
      incident: { urgency: 'attention', location: 'Packing hall — conveyor 2' },
      notes: 'Sifter making a grinding noise since this morning.',
    })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ isIncident: true, performedBy: 'packer-1' }).lean()
    expect(log.verifyState).toBe('awaiting')
    expect(log.verifyRole).toBe('supervisor')
    expect(log.incident.urgency).toBe('attention')
    expect(log.incident.location).toBe('Packing hall — conveyor 2')
    expect(log.scheduleId).toBeFalsy()
  })

  it('rejects an unknown urgency rather than storing junk', async () => {
    const res = await as(packer).post('/api/compliance/logs').send({
      type: 'hygiene', isIncident: true, incident: { urgency: 'catastrophic', location: 'X' },
    })
    expect(res.status).toBe(400)
  })

  it('a NON-incident ad-hoc entry is still managerial', async () => {
    expectDenied(await as(packer).post('/api/compliance/logs').send({ type: 'maintenance', notes: 'x' }), [403])
  })

  it('a manager\'s non-incident ad-hoc entry can still set cost and external performer', async () => {
    // Supervisor counts as a manager for ad-hoc purposes — the fix must not collateral-damage this.
    const res = await as(sup).post('/api/compliance/logs').send({
      type: 'maintenance', notes: 'Repaired the bearing.',
      details: { cost: 4500, kind: 'repair' }, externalPerformer: 'Local Vendor Co',
    })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findById(res.body.id).lean()
    expect(log.details.cost).toBe(4500)
    expect(log.externalPerformer).toBe('Local Vendor Co')
  })

  it('an incident cannot smuggle in cost, vendor, equipment, or external-performer — those are managerial-only', async () => {
    const fakeId = '507f1f77bcf86cd799439011'   // well-formed ObjectId, never actually resolved
    const res = await as(packer).post('/api/compliance/logs').send({
      type: 'maintenance', isIncident: true,
      incident: { urgency: 'note', location: 'x' },
      details: { cost: 999999 }, externalPerformer: 'ACME Corp',
      vendorId: fakeId, equipmentId: fakeId,
    })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findById(res.body.id).lean()
    expect(log.details?.cost).toBeUndefined()
    expect(log.externalPerformer).toBeFalsy()
    expect(log.vendorId).toBeFalsy()
    expect(log.equipmentId).toBeFalsy()
  })

  it('an incident with no location cannot smuggle raw body `target` into the stored target either', async () => {
    const res = await as(packer).post('/api/compliance/logs').send({
      type: 'maintenance', isIncident: true,
      incident: { urgency: 'note' },   // location omitted — pickIncident yields ''
      target: 'anything they want',    // attacker-controlled; must never land on the log
    })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findById(res.body.id).lean()
    expect(log.target).not.toBe('anything they want')
    expect(log.target).toBe('')
  })

  it('a stop-work incident raises a live alarm immediately', async () => {
    const SystemFlag = (await import('./models/SystemFlag')).default
    await as(packer).post('/api/compliance/logs').send({
      type: 'hygiene', isIncident: true,
      incident: { urgency: 'stop_work', location: 'Mill floor' }, notes: 'Oil leak onto the line.',
    })
    const flag: any = await SystemFlag.findOne({ orgId: ORG, type: 'compliance_incident' }).lean()
    expect(flag).toBeTruthy()
    expect(flag.severity).toBe('critical')
  })
})
