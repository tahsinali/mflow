import { describe, it, beforeAll, expect } from 'vitest'
import { connectDB } from './db'
import { as, makeJob, makeTask } from './test/http'

const ORG = 'org-wh'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const packer = { roles: ['packer'], orgId: ORG, uid: 'uid-packer' }

beforeAll(async () => { await connectDB() })

describe('work history', () => {
  it('rejects non-oversight roles', async () => {
    const res = await as(packer).get('/api/work-history?userId=whoever')
    expect(res.status).toBe(403)
  })

  it('requires a userId', async () => {
    const res = await as(pm).get('/api/work-history')
    expect(res.status).toBe(400)
  })

  it('returns a worker’s completed tasks with produced qty, PO, job, and goods status', async () => {
    const job = await makeJob(ORG, { shortId: 'SH-9', product: 'Jowar Atta', poNumber: 'PO-XYZ', status: 'dispatched', packedUnits: 200 })
    await makeTask(ORG, {
      jobId: job._id, taskType: 'packer_box_and_carton', status: 'done',
      assignedTo: 'uid-worker', assignedToName: 'Asha',
      completedAt: new Date('2026-07-13T05:00:00Z'), completionData: { filledUnits: 200 },
    })
    const res = await as(pm).get('/api/work-history?userId=uid-worker')
    expect(res.status).toBe(200)
    const rows = res.body.rows as any[]
    expect(rows.length).toBe(1)
    const r = rows[0]
    expect(r.jobShortId).toBe('SH-9')
    expect(r.product).toBe('Jowar Atta')
    expect(r.poNumbers).toContain('PO-XYZ')
    expect(r.taskLabel).toBe('Pack & carton')
    expect(r.producedQty).toBe(200)
    expect(r.producedUnit).toBe('units')
    expect(r.goodsDispatched).toBe(true)
  })

  it('shows unit progress against the job target ("241 / 540 units labelled")', async () => {
    const job = await makeJob(ORG, { shortId: 'SH-T', product: 'Atta', poNumber: 'PO-T', targetUnits: 540 })
    await makeTask(ORG, {
      jobId: job._id, taskType: 'packer_apply_labels', status: 'done',
      assignedTo: 'uid-lab', completedAt: new Date('2026-07-13T05:00:00Z'), completionData: { total: 241 },
    })
    const res = await as(pm).get('/api/work-history?userId=uid-lab')
    const r = res.body.rows[0]
    expect(r.producedLabel).toBe('241 / 540 units labelled')
    expect(r.producedQty).toBe(241)
  })

  it('filters by product name and date range', async () => {
    const jobA = await makeJob(ORG, { shortId: 'SH-A', product: 'Besan', poNumber: 'PO-A' })
    const jobB = await makeJob(ORG, { shortId: 'SH-B', product: 'Khapli Atta', poNumber: 'PO-B' })
    await makeTask(ORG, { jobId: jobA._id, taskType: 'miller_milling', status: 'done', assignedTo: 'uid-w2', completedAt: new Date('2026-07-13T05:00:00Z'), completionData: { milledTotalKg: 50 } })
    await makeTask(ORG, { jobId: jobB._id, taskType: 'miller_milling', status: 'done', assignedTo: 'uid-w2', completedAt: new Date('2026-07-13T05:00:00Z'), completionData: { milledTotalKg: 80 } })

    const filtered = await as(pm).get('/api/work-history?userId=uid-w2&product=khapli')
    expect(filtered.body.rows.map((r: any) => r.jobShortId)).toEqual(['SH-B'])

    const outOfRange = await as(pm).get('/api/work-history?userId=uid-w2&from=2026-07-14T00:00:00Z')
    expect(outOfRange.body.rows.length).toBe(0)
  })
})
