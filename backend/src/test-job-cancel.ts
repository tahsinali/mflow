import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'

const pm = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const sup = (org: string) => ({ roles: ['supervisor'], orgId: org })

const mkJob = (org: string, extra: Record<string, unknown> = {}) => ProductionJob.create({
  orgId: org, product: 'Guntur Chili', productCategory: 'spice', qty: 50, unit: 'kg',
  deliveryDeadline: new Date('2026-08-10'), createdBy: 'seed', shortId: 'GU-1',
  poNumber: 'PO-X', clientGstin: 'G1', status: 'pending', targetUnits: 50,
  dispatchState: 'not_dispatched', sourceAllocations: [{ poNumber: 'PO-X', clientGstin: 'G1', units: 50 }],
  ...extra,
})

const mkTask = (org: string, jobId: any, taskType: string, status: string, seq: number, extra: Record<string, unknown> = {}) =>
  Task.create({ orgId: org, jobId, taskType, roleRequired: 'packer', status, sequence: seq, ...extra } as any)

describe('per-job cancel + reopen', () => {
  beforeAll(async () => { await connectDB() })

  it('cancels a live job: job→cancelled (snapshot), open tasks→expired (snapshot), done tasks untouched', async () => {
    const org = await makeOrg()
    const job = await mkJob(org)
    const done = await mkTask(org, job._id, 'packer_code_all_pouches', 'done', 1)
    const ready = await mkTask(org, job._id, 'packer_apply_labels', 'ready', 2)
    const locked = await mkTask(org, job._id, 'packer_box_and_carton', 'locked', 3)

    const r = await as(pm(org)).post(`/api/jobs/${job._id}/cancel`).send({ reason: 'client dropped the line' })
    expect(r.status).toBe(200)

    const j = (await ProductionJob.findById(job._id))!
    expect(j.get('status')).toBe('cancelled')
    expect(j.get('statusBeforeExpiry')).toBe('pending')
    expect(j.get('closedReason')).toContain('client dropped the line')

    expect((await Task.findById(done._id))!.get('status')).toBe('done')          // untouched
    const ra = (await Task.findById(ready._id))!
    expect(ra.get('status')).toBe('expired'); expect(ra.get('statusBeforeExpiry')).toBe('ready')
    const la = (await Task.findById(locked._id))!
    expect(la.get('status')).toBe('expired'); expect(la.get('statusBeforeExpiry')).toBe('locked')
  })

  it('reopen restores the job and each task to its snapshotted status', async () => {
    const org = await makeOrg()
    const job = await mkJob(org, { status: 'qc_hold' })
    const ready = await mkTask(org, job._id, 'packer_apply_labels', 'ready', 2)
    const locked = await mkTask(org, job._id, 'packer_box_and_carton', 'locked', 3)
    await as(pm(org)).post(`/api/jobs/${job._id}/cancel`).send({ reason: 'oops' })

    const r = await as(pm(org)).post(`/api/jobs/${job._id}/reopen`).send({})
    expect(r.status).toBe(200)
    const j = (await ProductionJob.findById(job._id))!
    expect(j.get('status')).toBe('qc_hold')
    expect(j.get('statusBeforeExpiry')).toBeFalsy()
    expect(j.get('closedReason')).toBeFalsy()
    const ra = (await Task.findById(ready._id))!
    expect(ra.get('status')).toBe('ready'); expect(ra.get('readyAt')).toBeTruthy()
    expect((await Task.findById(locked._id))!.get('status')).toBe('locked')
  })

  it('refuses cancel when already dispatched, or on a non-cancellable status', async () => {
    const org = await makeOrg()
    const shipped = await mkJob(org, { status: 'completed', dispatchState: 'dispatched' })
    const a = await as(pm(org)).post(`/api/jobs/${shipped._id}/cancel`).send({ reason: 'x' })
    expect(a.status).toBe(409); expect(a.body.error).toBe('already_dispatched')

    const gone = await mkJob(org, { status: 'cancelled' })
    const b = await as(pm(org)).post(`/api/jobs/${gone._id}/cancel`).send({ reason: 'x' })
    expect(b.status).toBe(409); expect(b.body.error).toBe('not_cancellable')
  })

  it('cancel requires a reason and a manager role', async () => {
    const org = await makeOrg()
    const job = await mkJob(org)
    expect((await as(pm(org)).post(`/api/jobs/${job._id}/cancel`).send({ reason: '  ' })).status).toBe(400)
    const forbidden = await as(sup(org)).post(`/api/jobs/${job._id}/cancel`).send({ reason: 'x' })
    expect(forbidden.status).toBe(403)
  })

  it('reopen refuses a job that is not cancelled, and one cancelled without a snapshot', async () => {
    const org = await makeOrg()
    const live = await mkJob(org)
    const a = await as(pm(org)).post(`/api/jobs/${live._id}/reopen`).send({})
    expect(a.status).toBe(409); expect(a.body.error).toBe('not_cancelled')

    const legacy = await mkJob(org, { status: 'cancelled' }) // no statusBeforeExpiry (pre-snapshot cancel)
    const b = await as(pm(org)).post(`/api/jobs/${legacy._id}/reopen`).send({})
    expect(b.status).toBe(409); expect(b.body.error).toBe('no_snapshot')
  })

  it('cancelling a makeup child reverses parent accounting; reopen re-applies it', async () => {
    const org = await makeOrg()
    const parent = await mkJob(org, { shortId: 'GU-2', status: 'dispatched', targetUnits: 100 })
    const child = await mkJob(org, { shortId: 'GU-2a', status: 'pending', targetUnits: 40, parentJobId: parent._id })
    await parent.updateOne({ makeupSpawnedUnits: 40, makeupChildJobIds: [child._id], remainderJobId: child._id })

    await as(pm(org)).post(`/api/jobs/${child._id}/cancel`).send({ reason: 'not needed' })
    let p = (await ProductionJob.findById(parent._id))!
    expect(p.get('makeupSpawnedUnits')).toBe(0)
    expect((p.get('makeupChildJobIds') as unknown[]).length).toBe(0)

    await as(pm(org)).post(`/api/jobs/${child._id}/reopen`).send({})
    p = (await ProductionJob.findById(parent._id))!
    expect(p.get('makeupSpawnedUnits')).toBe(40)
    expect((p.get('makeupChildJobIds') as unknown[]).map(String)).toContain(String(child._id))
    expect(String(p.get('remainderJobId'))).toBe(String(child._id))
  })
})
