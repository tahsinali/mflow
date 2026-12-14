import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'
import AttendanceDay from './models/AttendanceDay'

// Attendance Review doubles as the punch log: state=all with an employee and a month lists every day
// that person punched, clean ones included.

let orgId: string
const sup = () => as({ roles: ['supervisor'], orgId })

async function day(userId: string, userName: string, date: string, reviewState: 'clean' | 'open' | 'resolved' = 'clean') {
  await AttendanceDay.create({ orgId, userId, userName, date, reviewState, createdBy: 'seed' })
}

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg()
  await day('u-ravi', 'Ravi', '2026-11-28')
  await day('u-ravi', 'Ravi', '2026-12-02')
  await day('u-ravi', 'Ravi', '2026-12-03', 'open')
  await day('u-asha', 'Asha', '2026-12-02')
})

test('filters by employee and month, clean days included under all', async () => {
  const r = await sup().get('/api/attendance/review?state=all&userId=u-ravi&from=2026-12-01&to=2026-12-31')
  expect(r.status).toBe(200)
  expect(r.body.days.map((d: any) => d.date)).toEqual(['2026-12-03', '2026-12-02'])
})

test('employee filter alone spans months; month alone spans employees', async () => {
  const one = await sup().get('/api/attendance/review?state=all&userId=u-ravi')
  expect(one.body.days).toHaveLength(3)
  const month = await sup().get('/api/attendance/review?state=all&from=2026-12-01&to=2026-12-31')
  expect(month.body.days.map((d: any) => d.userName).sort()).toEqual(['Asha', 'Ravi', 'Ravi'])
})

test('state still narrows within the filters', async () => {
  const r = await sup().get('/api/attendance/review?state=open&userId=u-ravi')
  expect(r.body.days.map((d: any) => d.date)).toEqual(['2026-12-03'])
})

test('another org or a floor role sees nothing', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/attendance/review?state=all&userId=u-ravi'))
  const other = await as({ roles: ['supervisor'], orgId: await makeOrg() }).get('/api/attendance/review?state=all&userId=u-ravi')
  expect(other.body.days).toEqual([])
})
