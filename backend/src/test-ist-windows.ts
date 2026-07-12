import { test } from 'vitest'
import assert from 'assert'
import { startOfIstWeek, rollingWindowIst, IST_MS, DAY_MS } from './services/fgValueReport'

test('startOfIstWeek returns Monday 00:00 IST', () => {
  // 2026-07-12 is a Sunday; IST week Monday is 2026-07-06
  const wed = new Date('2026-07-08T09:00:00Z') // Wed 14:30 IST
  const mon = startOfIstWeek(wed)
  // Monday 2026-07-06 00:00 IST == 2026-07-05T18:30:00Z
  assert.equal(mon.toISOString(), '2026-07-05T18:30:00.000Z')
})

test('rollingWindowIst spans the given hours ending at now', () => {
  const now = new Date('2026-07-12T03:00:00Z')
  const w = rollingWindowIst(now, 24)
  assert.equal(w.to.getTime(), now.getTime())
  assert.equal(w.from.getTime(), now.getTime() - 24 * 3600 * 1000)
})
