import { test } from 'vitest'
import assert from 'assert'
import { soCode, computeJobFillKg, bucketByDispatch } from './services/productionProgress'

test('soCode = 2 client initials + month letter + IST day', () => {
  assert.equal(soCode('Moksh', new Date('2026-07-14T04:00:00Z')), 'MOG14') // Jul→G, 14th
  assert.equal(soCode('Zepto', new Date('2026-12-01T20:00:00Z')), 'ZEL02') // 02:00 IST Dec 2 → Dec→L, 02
  assert.equal(soCode('A', new Date('2026-01-05T06:00:00Z')), 'AXA05')      // padded to 2, Jan→A
  assert.equal(soCode('FirstClub', new Date('2026-07-13T04:00:00Z')), 'FCG13') // camelCase → first letter of each word
  assert.equal(soCode('First Club', new Date('2026-07-13T04:00:00Z')), 'FCG13') // spaced words too
})

test('computeJobFillKg converts units→kg and passes sieved through', () => {
  const r = computeJobFillKg({ targetUnits: 300, packSizeGrams: 1000, milledTotalKg: 120, packedTotalKg: 80 }, 95, 40)
  // coded/labeled are unit-based intermediate stages the helper returns as 0 (callers fill them from
  // pack tallies); they're part of the shape so assert them explicitly.
  assert.deepEqual(r, { targetKg: 300, milledKg: 120, sievedKg: 95, codedKg: 0, labeledKg: 0, packedKg: 80, shippedKg: 40 })
})

test('bucketByDispatch splits on IST day boundaries', () => {
  const now = new Date('2026-07-12T04:00:00Z') // 09:30 IST Jul 12
  assert.equal(bucketByDispatch(new Date('2026-07-10T06:00:00Z'), now), 'past')
  assert.equal(bucketByDispatch(new Date('2026-07-12T10:00:00Z'), now), 'today') // 15:30 IST Jul 12
  assert.equal(bucketByDispatch(new Date('2026-07-15T06:00:00Z'), now), 'future')
  assert.equal(bucketByDispatch(null, now), 'future')
})
