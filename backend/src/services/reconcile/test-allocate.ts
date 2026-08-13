import { test } from 'vitest'
import assert from 'assert'
import { allocateShrink, type FefoLot } from './allocate'

const lot = (lotId: string, remaining: number, expired = false): FefoLot =>
  ({ lotId, label: lotId, remaining, expiresAt: null, expired })

test('allocateShrink: spends the gap oldest-first, never negative', () => {
  const lots = [lot('A', 3000, true), lot('B', 5000)]   // already FEFO-ordered by caller
  const { writeOffs, residual } = allocateShrink(4000, lots)
  assert.deepEqual(writeOffs.map(w => [w.lotId, w.qty]), [['A', 3000], ['B', 1000]])
  assert.equal(residual, 0)
})

test('allocateShrink: gap beyond total lot remaining leaves a residual', () => {
  const { writeOffs, residual } = allocateShrink(9000, [lot('A', 2000)])
  assert.deepEqual(writeOffs.map(w => [w.lotId, w.qty]), [['A', 2000]])
  assert.equal(residual, 7000)
})

test('allocateShrink: zero/negative gap writes nothing', () => {
  assert.deepEqual(allocateShrink(0, [lot('A', 2000)]), { writeOffs: [], residual: 0 })
  assert.deepEqual(allocateShrink(-5, [lot('A', 2000)]), { writeOffs: [], residual: 0 })
})
