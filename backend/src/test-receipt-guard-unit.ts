import { describe, it, expect } from 'vitest'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from './services/receiptGuard'

describe('receiptGuard', () => {
  it('alreadyApplied: true when the token is present on a receipt entry', () => {
    const po: any = { get: (k: string) => (k === 'receipts' ? [{ receiptToken: 'tok-1' }] : undefined) }
    expect(alreadyApplied(po, 'tok-1')).toBe(true)
    expect(alreadyApplied(po, 'tok-2')).toBe(false)
  })
  it('alreadyApplied: false for an undefined/empty token (no false no-op)', () => {
    const po: any = { get: () => [{ receiptToken: '' }] }
    expect(alreadyApplied(po, undefined)).toBe(false)
    expect(alreadyApplied(po, '')).toBe(false)
  })
  it('overReceiptBlocked: returns over-run indices when not confirmed', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 750 }]
    expect(overReceiptBlocked(lines, { 0: 750 }, false)).toEqual([0])
  })
  it('overReceiptBlocked: empty when confirmed', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 750 }]
    expect(overReceiptBlocked(lines, { 0: 750 }, true)).toEqual([])
  })
  it('parseReceiptToken: trims and rejects empty', () => {
    expect(parseReceiptToken({ receiptToken: '  abc ' })).toBe('abc')
    expect(parseReceiptToken({ receiptToken: '   ' })).toBeUndefined()
    expect(parseReceiptToken({})).toBeUndefined()
  })
})
