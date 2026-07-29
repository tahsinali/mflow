import { describe, it, beforeAll, expect } from 'vitest'
import { connectDB } from './db'
import { as, makeJob, makeTask } from './test/http'

// Fixed "now" the service can't see (it always uses real new Date()), so we date all test tasks
// relative to a recent instant. Tasks are placed in IST days within the last 90 days.
const DAY = 24 * 3600 * 1000
const now = Date.now()
const daysAgo = (n: number, hourUTC = 6) => { const d = new Date(now - n * DAY); d.setUTCHours(hourUTC, 0, 0, 0); return d }

const ORG = 'org-pt'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const packer = { roles: ['packer'], orgId: ORG, uid: 'uid-self-packer' }

beforeAll(async () => { await connectDB() })

// Helper: create a done milling task for a worker with a given kg on a given day.
async function milled(orgId: string, uid: string, kg: number, when: Date, jobExtra: Record<string, unknown> = {}) {
  const job = await makeJob(orgId, jobExtra)
  return makeTask(orgId, {
    jobId: job._id, taskType: 'miller_milling', status: 'done',
    assignedTo: uid, assignedToName: 'Test Worker', completedAt: when,
    completionData: { milledTotalKg: kg },
  })
}

describe('productivity trend', () => {
  it('rejects the roster for non-oversight roles', async () => {
    const res = await as(packer).get('/api/productivity-trend/roster')
    expect(res.status).toBe(403)
  })

  it('rejects worker drill-in for non-oversight roles', async () => {
    const res = await as(packer).get('/api/productivity-trend/worker/uid-someone')
    expect(res.status).toBe(403)
  })

  it('lets any worker fetch their OWN trend via /me', async () => {
    const res = await as(packer).get('/api/productivity-trend/me')
    expect(res.status).toBe(200)
    expect(res.body.trend.uid).toBe('uid-self-packer')
  })

  it('scores output as a ratio to the worker\'s own 90-day normal (units cancel)', async () => {
    const org = 'org-pt-idx'
    const uid = 'uid-miller-idx'
    // Baseline days: five tasks averaging 800 kg. Then a recent day at 1000 kg → ~125% self-index.
    await milled(org, uid, 700, daysAgo(60))
    await milled(org, uid, 800, daysAgo(50))
    await milled(org, uid, 800, daysAgo(40))
    await milled(org, uid, 900, daysAgo(30))
    await milled(org, uid, 800, daysAgo(20))   // mean so far incl recent below
    await milled(org, uid, 1000, daysAgo(1))    // recent, within 7d
    const res = await as({ roles: ['ops_manager'], orgId: org, uid: 'pm' }).get(`/api/productivity-trend/worker/${uid}`)
    expect(res.status).toBe(200)
    const t = res.body.trend
    // baseline = mean of all six = (700+800+800+900+800+1000)/6 = 833.3
    // 7-day window has only the 1000kg day → index ≈ 1000/833 ≈ 120%
    expect(t.status).toBe('ok')
    expect(t.d7).toBeGreaterThan(115)
    expect(t.d7).toBeLessThan(125)
    // 90-day window ≈ 100 (the normal itself), by construction
    expect(t.d90).toBeGreaterThanOrEqual(95)
    expect(t.d90).toBeLessThanOrEqual(105)
    const milling = t.breakdown.find((b: any) => b.taskType === 'miller_milling')
    expect(milling.unit).toBe('kg')
    expect(milling.building).toBe(false)
    expect(milling.sampleCount).toBe(6)
  })

  it('marks a task type "building" until it has enough samples, and excludes it from the index', async () => {
    const org = 'org-pt-build'
    const uid = 'uid-fresh'
    await milled(org, uid, 500, daysAgo(3))
    await milled(org, uid, 600, daysAgo(2))   // only 2 samples < MIN_SAMPLES(5)
    const res = await as({ roles: ['supervisor'], orgId: org, uid: 'sup' }).get(`/api/productivity-trend/worker/${uid}`)
    const t = res.body.trend
    expect(t.status).toBe('building')
    expect(t.d7).toBeNull()
    const milling = t.breakdown.find((b: any) => b.taskType === 'miller_milling')
    expect(milling.building).toBe(true)
    expect(milling.baseline).toBeNull()
  })

  it('flags a decliner and sorts the roster decliners-first', async () => {
    const org = 'org-pt-roster'
    // Steady worker: ~800 kg throughout.
    for (const d of [70, 60, 50, 40, 30, 20, 10, 2]) await milled(org, 'uid-steady', 800, daysAgo(d))
    // Falling worker: 900 kg historically, but a big recent drop to ~500 kg.
    for (const d of [70, 60, 50, 40, 30]) await milled(org, 'uid-falling', 900, daysAgo(d))
    for (const d of [3, 2, 1]) await milled(org, 'uid-falling', 500, daysAgo(d))

    const res = await as({ roles: ['plant_manager'], orgId: org, uid: 'pm' }).get('/api/productivity-trend/roster')
    expect(res.status).toBe(200)
    const roster = res.body.roster as any[]
    expect(roster.length).toBe(2)
    // Decliner surfaces first with a flag.
    expect(roster[0].uid).toBe('uid-falling')
    expect(roster[0].flag).toBe('falling')
    expect(roster[0].d7).toBeLessThan(roster[0].d90)
    // Steady worker not flagged.
    const steady = roster.find(r => r.uid === 'uid-steady')
    expect(steady.flag).toBeNull()
  })

  it('never counts a non-working day as zero — only active days feed the index', async () => {
    const org = 'org-pt-active'
    const uid = 'uid-sparse'
    // Work on only 6 distinct days spread across 90d; index must reflect those, not 90 zeros.
    for (const d of [80, 65, 50, 35, 20, 5]) await milled(org, uid, 800, daysAgo(d))
    const res = await as({ roles: ['ops_manager'], orgId: org, uid: 'pm' }).get(`/api/productivity-trend/worker/${uid}`)
    const t = res.body.trend
    expect(t.activeDays).toBe(6)
    expect(t.series.length).toBe(6)
    expect(t.d90).toBeGreaterThanOrEqual(95)   // steady output → ~100%, not dragged toward 0
  })

  it('isolates workers by org', async () => {
    const res = await as({ roles: ['plant_manager'], orgId: 'org-pt-empty', uid: 'pm' }).get('/api/productivity-trend/roster')
    expect(res.status).toBe(200)
    expect(res.body.roster).toEqual([])
  })
})
