import { describe, it, beforeAll, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeJob, makeTask, makePoDraft } from './test/http'
import PackTally from './models/PackTally'
import MillRun from './models/MillRun'

const ORG = 'org-tracer'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const packer = { roles: ['packer'], orgId: ORG, uid: 'uid-packer' }

beforeAll(async () => { await connectDB() })

describe('po tracer', () => {
  it('rejects non-oversight roles', async () => {
    const res = await as(packer).get('/api/po/tracer')
    expect(res.status).toBe(403)
  })

  it('drills SO → PO → Job → Task with live per-task progress', async () => {
    const job = await makeJob(ORG, {
      shortId: 'SH-5', product: 'Ragi Flour', clientSku: 'RAGI-5KG', poNumber: 'PO-1',
      grainVariety: 'ragi', packSizeGrams: 5000, targetUnits: 510, status: 'in_progress',
      sourceAllocations: [{ poNumber: 'PO-1', units: 510 }],
    })
    // Two milling loads (800 kg) and two label tallies (241 units) — the tracer sums them live.
    await MillRun.create({ orgId: ORG, jobId: job._id, equipmentId: new mongoose.Types.ObjectId(), millNumber: 1, createdBy: 'seed', hopperLoads: [{ kg: 400 }, { kg: 400 }] })
    await PackTally.create({ orgId: ORG, jobId: job._id, taskType: 'packer_apply_labels', count: 141, addedBy: 'seed' })
    await PackTally.create({ orgId: ORG, jobId: job._id, taskType: 'packer_apply_labels', count: 100, addedBy: 'seed' })
    await makeTask(ORG, { jobId: job._id, taskType: 'miller_milling', status: 'done', sequence: 1 })
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_apply_labels', status: 'in_progress', sequence: 2 })
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_seal_pouches', status: 'locked', sequence: 3 })
    await makeTask(ORG, { jobId: job._id, taskType: 'qm_qc_gate_2', status: 'blocked', sequence: 4 })
    await makePoDraft(ORG, {
      status: 'created', clientName: 'Meghna', poNumber: 'PO-1',
      dispatchTargetDate: new Date('2026-07-21T06:00:00Z'), createdJobIds: [job._id],
    })

    const res = await as(pm).get('/api/po/tracer')
    expect(res.status).toBe(200)
    const so = (res.body as any[]).find(s => s.clientName === 'Meghna')
    expect(so).toBeTruthy()
    expect(so.soCode).toBe('MEG21')            // Daily-Review label: ME + G(Jul) + 21
    expect(so.dispatchTargetDate).toBeTruthy()
    expect(so.poNumbers).toEqual(['PO-1'])
    expect(so.jobs.length).toBe(1)

    const j = so.jobs[0]
    expect(j.shortId).toBe('SH-5')
    expect(j.poNumbers).toEqual(['PO-1'])
    const byType = Object.fromEntries(j.tasks.map((t: any) => [t.taskType, t]))
    expect(byType.packer_apply_labels.detail).toBe('241 / 510 units labelled')
    expect(byType.packer_apply_labels.status).toBe('in_progress')
    expect(byType.miller_milling.detail).toBe('800 kg milled')
    // The four board buckets are derivable from status: done / in_progress / remaining / held-failed.
    expect(byType.packer_seal_pouches.status).toBe('locked')
    expect(byType.qm_qc_gate_2.status).toBe('blocked')
  })

  it('keeps recent completed SOs but drops ones dispatched beyond the window', async () => {
    const dayMs = 86_400_000
    const oldJob = await makeJob(ORG, { shortId: 'SH-OLD' })
    await makePoDraft(ORG, {
      status: 'completed', clientName: 'OldHistory', poNumber: 'PO-OLD',
      dispatchTargetDate: new Date(Date.now() - 60 * dayMs), createdJobIds: [oldJob._id],
    })
    const recentJob = await makeJob(ORG, { shortId: 'SH-RECENT' })
    await makePoDraft(ORG, {
      status: 'completed', clientName: 'RecentHistory', poNumber: 'PO-RECENT',
      dispatchTargetDate: new Date(Date.now() - 5 * dayMs), createdJobIds: [recentJob._id],
    })
    const res = await as(pm).get('/api/po/tracer')
    const names = (res.body as any[]).map(s => s.clientName)
    expect(names).toContain('RecentHistory')   // dispatched 5 days ago — within 30-day window
    expect(names).not.toContain('OldHistory')  // dispatched 60 days ago — dropped
  })

  it('scopes jobs to their member PO via sourceAllocations', async () => {
    const jobA = await makeJob(ORG, { shortId: 'SH-A', poNumber: 'PO-A', sourceAllocations: [{ poNumber: 'PO-A', units: 10 }] })
    const jobB = await makeJob(ORG, { shortId: 'SH-B', poNumber: 'PO-B', sourceAllocations: [{ poNumber: 'PO-B', units: 20 }] })
    await makePoDraft(ORG, {
      status: 'created', clientName: 'TwoWarehouse', poNumber: 'PO-A + PO-B',
      sourcePos: [{ poNumber: 'PO-A' }, { poNumber: 'PO-B' }],
      dispatchTargetDate: new Date('2026-08-02T06:00:00Z'), createdJobIds: [jobA._id, jobB._id],
    })
    const res = await as(pm).get('/api/po/tracer')
    const so = (res.body as any[]).find(s => s.clientName === 'TwoWarehouse')
    expect(so.poNumbers.sort()).toEqual(['PO-A', 'PO-B'])
    expect(so.jobs.find((j: any) => j.shortId === 'SH-A').poNumbers).toEqual(['PO-A'])
    expect(so.jobs.find((j: any) => j.shortId === 'SH-B').poNumbers).toEqual(['PO-B'])
  })
})
