import { expect, test } from 'vitest'
import { pastExpiryRows, type OpenPoRow } from './PastExpiryPos'

const today = '2026-11-06'
const row = (poNumber: string, extra: Partial<OpenPoRow>): OpenPoRow => ({
  poNumber, clientGstin: 'G', client: 'C', target: '2026-11-10', expiry: null, poExpiry: null, orderedUnits: 100, shippedUnits: 0, remainingUnits: 100, ...extra,
})

test('lists open POs past their expiry, and nothing else', () => {
  const rows = [
    row('PAST', { expiry: '2026-11-01', target: '2026-11-09' }),                    // ship date ahead, expiry gone
    row('LATE', { target: '2026-11-04' }),                                          // past its ship date, no expiry
    row('LIVE', { target: '2026-11-04', expiry: '2026-11-20' }),
    row('TODAY', { expiry: today }),                                                // expires today: not past yet
    row('DONE', { expiry: '2026-11-01', remainingUnits: 0 }),                       // nothing left to ship
    row('NEW', {}),
  ]
  expect(pastExpiryRows(rows, today).map(r => r.poNumber).sort()).toEqual(['PAST'])
})

test("a client's extension on the PO itself counts over the batch's expiry", () => {
  expect(pastExpiryRows([row('X', { expiry: '2026-11-01', poExpiry: '2026-12-01' })], today)).toEqual([])
  expect(pastExpiryRows([row('Y', { expiry: '2026-12-01', poExpiry: '2026-11-01' })], today).map(r => r.poNumber)).toEqual(['Y'])
})
