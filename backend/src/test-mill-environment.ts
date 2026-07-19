import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ComplianceLog from './models/ComplianceLog'
import Task from './models/Task'
import ProductionJob from './models/ProductionJob'
import { millEnvironmentForJob, productionWindow, type ComplianceType } from './services/complianceContext'
import { makeOrg } from './test/http'

// Mill environment in the trace report: every compliance log inside the job's production window
// (uncapped), plus the most recent log of each type BEFORE the window so the section is never empty.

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

const log = (type: ComplianceType, iso: string, extra: Record<string, unknown> = {}) =>
  ComplianceLog.create({
    orgId, type, performedAt: at(iso), target: `${type} target`, result: 'ok',
    createdBy: 'test', ...extra,
  })

test('window is first task start to last task completion', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:40:00Z'), completedAt: at('2026-07-14T09:00:00Z') },
    { startedAt: at('2026-07-14T10:00:00Z'), completedAt: at('2026-07-14T17:05:00Z') },
  ])
  const w = await productionWindow(orgId, String(job._id))
  expect(w!.from.toISOString()).toBe('2026-07-14T06:40:00.000Z')
  expect(w!.to.toISOString()).toBe('2026-07-14T17:05:00.000Z')
})

test('a job with no started tasks yields no window and an empty section', async () => {
  const job = await makeJob([{}])
  expect(await productionWindow(orgId, String(job._id))).toBeNull()
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.window).toBeNull()
  expect(env.inWindow).toEqual([])
  expect(env.prior).toEqual([])
})

test('in-flight job (started, not finished) runs the window to now rather than returning nothing', async () => {
  const job = await makeJob([{ startedAt: at('2026-07-14T06:40:00Z') }])
  const w = await productionWindow(orgId, String(job._id))
  expect(w).not.toBeNull()
  expect(w!.to.getTime()).toBeGreaterThan(w!.from.getTime())
})

test('captures every in-window log — uncapped', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  for (let i = 0; i < 25; i++) await log('hygiene', `2026-07-14T${String(7 + (i % 10)).padStart(2, '0')}:00:00Z`)
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.inWindow.length).toBe(25)
})

test('includes the most recent PRIOR log per type, with the day gap', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  await log('pest', '2026-07-01T09:00:00Z')      // older — should be ignored
  await log('pest', '2026-07-08T09:00:00Z')      // most recent prior → 6 days before
  await log('maintenance', '2026-07-02T09:00:00Z')

  const env = await millEnvironmentForJob(orgId, String(job._id))
  const pest = env.prior.find(e => e.type === 'pest')!
  expect(pest.performedAt.toISOString()).toBe('2026-07-08T09:00:00.000Z')
  expect(pest.daysBeforeWindow).toBe(5)          // 08 Jul 09:00 → 14 Jul 06:00 is 5 whole days
  expect(pest.gapLabel).toBe('5 days')
  expect(env.prior.find(e => e.type === 'maintenance')).toBeTruthy()
  expect(env.prior.find(e => e.type === 'hygiene')).toBeUndefined()  // none exists
})

test('a pre-production clean minutes before the window reads in minutes, not "0 days"', async () => {
  // The commonest real case by far: you clean, then you start. Always prior, always a sub-day gap.
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:40:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  await log('hygiene', '2026-07-14T06:15:00Z', { target: 'Pre-production line clean' })
  const env = await millEnvironmentForJob(orgId, String(job._id))
  const clean = env.prior.find(e => e.type === 'hygiene')!
  expect(clean.daysBeforeWindow).toBe(0)
  expect(clean.gapLabel).toBe('25 minutes')
})

test('mid-range gaps read in hours', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T12:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  await log('pest', '2026-07-14T04:00:00Z')
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.prior.find(e => e.type === 'pest')!.gapLabel).toBe('8 hours')
})

test('a log exactly at the window start counts as in-window, not as prior context', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  await log('hygiene', '2026-07-14T06:00:00Z')
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.inWindow.length).toBe(1)
  expect(env.prior.find(e => e.type === 'hygiene')).toBeUndefined()
})

test('a failed compliance log is reported, not hidden', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  await log('pest', '2026-07-14T10:00:00Z', { result: 'fail', notes: 'activity found at station 3' })
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.inWindow[0].result).toBe('fail')
})

test('another org\'s compliance logs never leak into this job\'s window', async () => {
  const otherOrg = await makeOrg()
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  await ComplianceLog.create({
    orgId: otherOrg, type: 'hygiene', performedAt: at('2026-07-14T10:00:00Z'),
    target: 'other org', result: 'ok', createdBy: 'test',
  })
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.inWindow).toEqual([])
})

test('photos come through and notes are carried (internal-only downstream)', async () => {
  const job = await makeJob([
    { startedAt: at('2026-07-14T06:00:00Z'), completedAt: at('2026-07-14T18:00:00Z') },
  ])
  // Note: ComplianceLog requires photos[].url, so a blank-url photo can't be persisted — the
  // defensive filter in toEntry() only guards lean() reads of any legacy/partial doc.
  await log('hygiene', '2026-07-14T07:00:00Z', {
    notes: 'sieve body wiped',
    photos: [{ url: 'https://storage.googleapis.com/a.jpg' }],
  })
  const env = await millEnvironmentForJob(orgId, String(job._id))
  expect(env.inWindow[0].photos).toEqual([{ url: 'https://storage.googleapis.com/a.jpg' }])
  expect(env.inWindow[0].notes).toBe('sieve body wiped')
})
