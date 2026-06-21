import { test } from 'vitest'
import assert from 'assert'
import { financialYear } from './services/challanNumber'

test('challan-number FY pure-function assertions', () => {
  // Indian FY runs Apr 1 – Mar 31. Jun 2026 → 2026-27; Feb 2027 → 2026-27; Apr 2027 → 2027-28.
  assert.equal(financialYear(new Date('2026-06-20T00:00:00+05:30')), '2026-27')
  assert.equal(financialYear(new Date('2027-02-10T00:00:00+05:30')), '2026-27')
  assert.equal(financialYear(new Date('2027-04-01T00:00:00+05:30')), '2027-28')
})
