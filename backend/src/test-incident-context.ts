import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Task from './models/Task'
import ProductionJob from './models/ProductionJob'
import Incident from './models/Incident'
import { incidentsForJob } from './services/incidentContext'
import { makeOrg } from './test/http'

// Facility incidents in the trace report: reactive tickets overlapping the job's production window,
// plus a 24h look-back for issues that led into the run. Matched by TIME only — Incident carries no
// jobId — so the window boundaries and the look-back are the whole contract.

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const at = (iso: string) => new Date(iso)

async function makeJob(taskTimes: { startedAt?: Date; completedAt?: Date }[]) {
  const job = await ProductionJob.create({
    orgId, product: 'Sharbati Atta', productCategory: 'flour', qty: 100, unit: 'kg',
    grainVariety: 'sharbati', createdBy: 'test',
    deliveryDeadline: at('2026-07-24T00:00:00Z'),
  })
  for (const [i, t] of taskTimes.entries()) {
    await Task.create({
      orgId, jobId: job._id, taskType: `t${i}`, roleRequired: 'packer', sequence: i,
      status: t.completedAt ? 'done' : 'in_progress', ...t,
    })
  }
  return job
}

const incident = (iso: string, extra: Record<string, unknown> = {}) =>
  Incident.create({
    orgId, type: 'maintenance', reportedBy: 'u1', reportedByName: 'Ravi',
    reportedAt: at(iso), createdBy: 'u1', ...extra,
  })

const window = { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') }

test('a job with no started tasks yields no window and empty lists', async () => {
  const job = await makeJob([{}])
  const inc = await incidentsForJob(orgId, String(job._id))
  expect(inc.window).toBeNull()
  expect(inc.during).toEqual([])
  expect(inc.prior).toEqual([])
})

test('incidents reported inside the window land in `during`', async () => {
  const job = await makeJob([window])
  await incident('2026-07-14T09:30:00Z')
  await incident('2026-07-14T15:00:00Z', { type: 'pest' })
  const inc = await incidentsForJob(orgId, String(job._id))
  expect(inc.during.length).toBe(2)
  expect(inc.prior.length).toBe(0)
})

test('an incident within 24h BEFORE the window is `prior`, with a gap label', async () => {
  const job = await makeJob([window])
  await incident('2026-07-13T21:00:00Z')            // 9h before start
  const inc = await incidentsForJob(orgId, String(job._id))
  expect(inc.during.length).toBe(0)
  expect(inc.prior.length).toBe(1)
  expect(inc.prior[0].prior).toBe(true)
  expect(inc.prior[0].gapLabel).toBe('9 hours')
})

test('incidents outside the widened window are excluded', async () => {
  const job = await makeJob([window])
  await incident('2026-07-13T05:00:00Z')            // >24h before start — dropped
  await incident('2026-07-14T18:30:00Z')            // after the window closes — dropped
  const inc = await incidentsForJob(orgId, String(job._id))
  expect(inc.during.length).toBe(0)
  expect(inc.prior.length).toBe(0)
})

test('resolvedAt is derived from the terminal state (review for approved/rejected, triage for dismissed)', async () => {
  const job = await makeJob([window])
  await incident('2026-07-14T08:00:00Z', {
    status: 'approved', reviewedAt: at('2026-07-14T12:00:00Z'), reviewReason: 'fixed',
  })
  await incident('2026-07-14T08:30:00Z', {
    status: 'dismissed', triagedAt: at('2026-07-14T09:00:00Z'), dismissReason: 'not an issue',
  })
  await incident('2026-07-14T10:00:00Z', { status: 'reported' })   // still open → no resolvedAt
  const inc = await incidentsForJob(orgId, String(job._id))
  const byStatus = Object.fromEntries(inc.during.map(e => [e.status, e]))
  expect(byStatus.approved.resolvedAt?.toISOString()).toBe('2026-07-14T12:00:00.000Z')
  expect(byStatus.approved.outcomeReason).toBe('fixed')
  expect(byStatus.dismissed.resolvedAt?.toISOString()).toBe('2026-07-14T09:00:00.000Z')
  expect(byStatus.reported.resolvedAt).toBeNull()
})

test('money fields (cost/vendor) are never projected into the trace entry', async () => {
  const job = await makeJob([window])
  await incident('2026-07-14T09:00:00Z', {
    actions: [{ by: 'u2', byName: 'Doer', notes: 'replaced belt', cost: 4500 }],
  })
  const inc = await incidentsForJob(orgId, String(job._id))
  const serialized = JSON.stringify(inc.during[0])
  expect(serialized).not.toContain('4500')
  expect(serialized).not.toContain('cost')
})
