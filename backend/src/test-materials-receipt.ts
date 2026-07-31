import { describe, it, expect } from 'vitest'
import { receiptOverRuns } from './services/materials'

describe('receiptOverRuns', () => {
  it('flags a line that would exceed qtyOrdered', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 750 }]
    expect(receiptOverRuns(lines, { 0: 750 })).toEqual([0])
  })
  it('allows a partial that stays within order', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 0 }]
    expect(receiptOverRuns(lines, { 0: 500 })).toEqual([])
  })
  it('allows receiving exactly up to qtyOrdered', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 250 }]
    expect(receiptOverRuns(lines, { 0: 500 })).toEqual([])
  })
  it('flags only the over-run lines in a multi-line receive', () => {
    const lines = [{ qtyOrdered: 100, qtyReceived: 90 }, { qtyOrdered: 100, qtyReceived: 0 }]
    expect(receiptOverRuns(lines, { 0: 20, 1: 50 })).toEqual([0])
  })
})
