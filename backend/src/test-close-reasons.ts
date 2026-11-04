import { test, expect } from 'vitest'
import { closeReasonCodeOf, isPickableReason, CLOSE_REASON_LABELS } from './services/closeReasons'

test('the five close reasons, a note after " — ", and the legacy notes', () => {
  expect(CLOSE_REASON_LABELS).toEqual(['Fully shipped', 'Partially fulfilled', 'Client cancelled', 'Will not fulfill', 'PO expired', 'Duplicate / entered by mistake'])
  expect(closeReasonCodeOf('Will not fulfill — no capacity')).toBe('will_not_fulfill')
  expect(closeReasonCodeOf('Client cancelled')).toBe('client_cancelled')
  expect(closeReasonCodeOf('Closed automatically: PO expired 2026-10-14')).toBe('po_expired')
  expect(closeReasonCodeOf('Bulk close 18 Oct (Tahsin): POs older than 2 weeks; NOICE older than 7 days')).toBe('po_expired')
  expect(closeReasonCodeOf('Shipped short — balance not needed')).toBe('partially_fulfilled')   // retired wording
  expect(closeReasonCodeOf('Partially fulfilled — 40 of 60 sent')).toBe('partially_fulfilled')
  expect(closeReasonCodeOf(null)).toBeNull()
  expect(isPickableReason('Duplicate / entered by mistake — typed twice')).toBe(true)
  expect(isPickableReason('Client cancelledx')).toBe(false)
  expect(isPickableReason('Shipped short — balance not needed')).toBe(false)
})
