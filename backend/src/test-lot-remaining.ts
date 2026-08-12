import { test } from 'vitest'
import assert from 'assert'
import { walkLotRemaining, splitRemaining, type LotInput } from './services/lotRemaining'

const PAST = new Date(Date.now() - 3 * 864e5)
const FUTURE = new Date(Date.now() + 30 * 864e5)
const NOW = new Date()

test('splitRemaining: a fully-drawn expired lot nets to 0 (the expired-ghost fix)', () => {
  // Old expired lot (4000kg) + fresh lot (2000kg); 4000kg consumed. FEFO empties the expired one first.
  const lots: LotInput[] = [
    { _id: 'old', expiresAt: PAST, createdAt: new Date(Date.now() - 10 * 864e5), qcPassed: true, effectiveKg: 4000 },
    { _id: 'new', expiresAt: FUTURE, createdAt: new Date(), qcPassed: true, effectiveKg: 2000 },
  ]
  const s = splitRemaining(lots, 4000, NOW)
  assert.equal(s.expiredKg, 0, 'the fully-consumed expired lot no longer shows as expired')
  assert.equal(s.qcPassedOnHand, 2000, 'the fresh lot is the drawable remainder')
})

test('walkLotRemaining: partial draw leaves the tail lot partially remaining, FEFO order', () => {
  const lots: LotInput[] = [
    { _id: 'a', expiresAt: new Date(Date.now() + 5 * 864e5), createdAt: NOW, qcPassed: true, effectiveKg: 100 },
    { _id: 'b', expiresAt: new Date(Date.now() + 40 * 864e5), createdAt: NOW, qcPassed: true, effectiveKg: 100 },
  ]
  const rem = walkLotRemaining(lots, 150, NOW)
  assert.deepEqual(rem.map(r => [r._id, r.remaining]), [['a', 0], ['b', 50]], 'soonest-expiry drained first')
})

test('splitRemaining: non-qc lots count toward neither bucket; expired non-drawable stays separate', () => {
  const lots: LotInput[] = [
    { _id: 'pending', expiresAt: FUTURE, createdAt: NOW, qcPassed: false, effectiveKg: 100 },
    { _id: 'fresh', expiresAt: FUTURE, createdAt: NOW, qcPassed: true, effectiveKg: 100 },
    { _id: 'exp', expiresAt: PAST, createdAt: NOW, qcPassed: true, effectiveKg: 100 },
  ]
  const s = splitRemaining(lots, 0, NOW)
  assert.equal(s.qcPassedOnHand, 100, 'only the fresh qc-passed lot is drawable')
  assert.equal(s.expiredKg, 100, 'the qc-passed expired lot is the expired remainder')
})
