import { describe, it, expect } from 'vitest'
import { openPoState } from './services/dispatchHistory'

describe('Dispatcher PO status — open POs by target and expiry (IST days)', () => {
  const now = new Date('2026-10-18T22:00:00+05:30')
  it('before or on target → open', () => {
    expect(openPoState('2026-10-18T07:30:00.000Z', '2026-10-20T07:30:00.000Z', now)).toBe('open')
    expect(openPoState('2026-10-21T07:30:00.000Z', null, now)).toBe('open')
  })
  it('past target, expiry today or later → late', () => {
    expect(openPoState('2026-10-15T07:30:00.000Z', '2026-10-18T07:30:00.000Z', now)).toBe('open_late')
  })
  it('past expiry → expired; no expiry falls back to the target', () => {
    expect(openPoState('2026-10-10T07:30:00.000Z', '2026-10-12T07:30:00.000Z', now)).toBe('open_expired')
    expect(openPoState('2026-10-10T07:30:00.000Z', null, now)).toBe('open_expired')
  })
})
