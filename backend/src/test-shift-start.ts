import { beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import AttendancePunch from './models/AttendancePunch'
import WorkerWage from './models/WorkerWage'
import { recomputeDay } from './services/attendance'

// Per-worker fixed shift start (design: "fixed per person, no rotation"). `dailyHours` already
// covers shift LENGTH per worker; `WorkerWage.shiftStart` is the other half — WHEN it starts —
// consumed only by late-arrival detection (`late_in`). Before this, every worker was judged
// against the ORG's single default window regardless of their own fixed hours.

const ORG_DEFAULTS = { weeklyOffDays: [0], attendance: { enabled: true } }   // 9:00 AM + 15 min grace
const MONTH = '2026-06'
const DATE = '2026-06-02'   // a Tuesday

let orgId: string
let ravi: any
const pm = () => as({ roles: ['plant_manager'], orgId })

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, { settings: ORG_DEFAULTS })
  ravi = await makeUser(orgId, { displayName: 'Ravi', joinedOn: new Date('2026-01-01') })
  await WorkerWage.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi',
    monthlyWage: 26000, dailyHours: 8, effectiveMonth: '2026-01', createdBy: 'seed',
  })
})

/** A punched-in-only session (no out) at an arbitrary IST clock time on `DATE`. Epoch-millisecond
 *  arithmetic, not manual field math, so an early-morning IST time that rolls back to the
 *  previous UTC day is handled correctly for free. */
async function punchInAt(istHHMM: string) {
  const [h, m] = istHHMM.split(':').map(Number)
  const istMinutesOfDay = h * 60 + m
  const utcMinutesOfDay = istMinutesOfDay - 330   // IST = UTC + 5:30
  const at = new Date(Date.parse(`${DATE}T00:00:00Z`) + utcMinutesOfDay * 60_000)
  await AttendancePunch.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'in',
    at, verdict: 'inside', source: 'self', createdBy: 'u',
  })
  await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')
}

const exceptions = async () =>
  (await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: DATE }).lean() as any)
    ?.exceptions?.map((e: any) => e.code) ?? []

const setShiftStart = (minutes: number | null) =>
  pm().post('/api/reports/wages').send({
    userId: ravi.firebaseUid, monthlyWage: 26000, dailyHours: 8, effectiveMonth: '2026-01', shiftStart: minutes,
  })

describe('per-worker fixed shift start', () => {
  it('with no shiftStart set, late-arrival falls back to the org default window', async () => {
    await punchInAt('10:00')   // org default: 9:00 + 15 min grace = late after 9:15
    expect(await exceptions()).toContain('late_in')
  })

  it('arriving on time for the ORG default is not late, with no shiftStart set', async () => {
    await punchInAt('09:05')   // within the 15-min grace
    expect(await exceptions()).not.toContain('late_in')
  })

  it('a worker with their OWN shift start is judged against it, not the org default', async () => {
    const res = await setShiftStart(14 * 60)   // 2:00 PM
    expect(res.status).toBe(201)

    // 2:10 PM — 10 minutes into a 2:00 PM shift, within the 15-min grace. Hours after the ORG's
    // 9:00 AM default, which would otherwise read as wildly late.
    await punchInAt('14:10')
    expect(await exceptions()).not.toContain('late_in')
  })

  it('the same worker IS late against their own start once past their own grace', async () => {
    await setShiftStart(14 * 60)
    await punchInAt('14:30')   // 30 minutes into a 2:00 PM shift — past the 15-min grace
    expect(await exceptions()).toContain('late_in')
  })

  it('clearing shiftStart (null) reverts to the org default window', async () => {
    await setShiftStart(14 * 60)
    // Would be fine against the 2 PM shift, but the org default (9:00) has long since passed.
    const cleared = await setShiftStart(null)
    expect(cleared.status).toBe(201)
    const doc = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: '2026-01' }).lean() as any
    expect(doc?.shiftStart).toBeUndefined()

    await punchInAt('14:10')
    expect(await exceptions()).toContain('late_in')   // now judged against 9:00 AM again
  })

  it('omitting shiftStart from the request leaves an existing value untouched', async () => {
    await setShiftStart(14 * 60)
    // A save that doesn't mention shiftStart at all (e.g. editing only the rate) must not silently
    // clear it — only an explicit `null` does that.
    const res = await pm().post('/api/reports/wages')
      .send({ userId: ravi.firebaseUid, monthlyWage: 27000, dailyHours: 8, effectiveMonth: '2026-01' })
    expect(res.status).toBe(201)
    const doc = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: '2026-01' }).lean() as any
    expect(doc?.shiftStart).toBe(14 * 60)
    expect(doc?.monthlyWage).toBe(27000)
  })

  it('rejects an out-of-range or malformed shiftStart', async () => {
    expect((await setShiftStart(1440)).status).toBe(400)     // a day only has 1440 minutes (0..1439)
    expect((await setShiftStart(-1)).status).toBe(400)
    const res = await pm().post('/api/reports/wages')
      .send({ userId: ravi.firebaseUid, monthlyWage: 26000, dailyHours: 8, effectiveMonth: '2026-01', shiftStart: 'noon' })
    expect(res.status).toBe(400)
  })

  it('shiftStart is money-gated, same as the rest of the wage row', async () => {
    expectDenied(await as({ roles: ['packer'], orgId }).post('/api/reports/wages')
      .send({ userId: ravi.firebaseUid, monthlyWage: 26000, dailyHours: 8, effectiveMonth: '2026-01', shiftStart: 480 }))
  })

  it('GET /reports/wages returns shiftStart alongside the rest of the row', async () => {
    await setShiftStart(8 * 60 + 30)   // 8:30 AM
    const res = await pm().get(`/api/reports/wages?month=${MONTH}`)
    const row = res.body.wages.find((w: any) => w.userId === ravi.firebaseUid)
    expect(row.shiftStart).toBe(8 * 60 + 30)
  })
})
