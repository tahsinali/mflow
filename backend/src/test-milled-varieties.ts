import { test } from 'vitest'
import assert from 'assert'
import { computeNonMilledSet } from './services/milledVarieties'

test('repack-only variety is excluded (no in-house job, no sub-lot)', () => {
  const s = computeNonMilledSet([{ grainVariety: 'guntur-chilli', productionMode: 'repack' }], [])
  assert.ok(s.has('guntur-chilli'))
})

test('outsourced-only variety is excluded', () => {
  const s = computeNonMilledSet([{ grainVariety: 'makhana', productionMode: 'outsourced' }], [])
  assert.ok(s.has('makhana'))
})

test('in-house variety is NOT excluded', () => {
  const s = computeNonMilledSet([{ grainVariety: 'sharbati', productionMode: 'in_house' }], [])
  assert.ok(!s.has('sharbati'))
})

test('variety that is BOTH repacked and milled in-house stays in the pool', () => {
  const s = computeNonMilledSet(
    [{ grainVariety: 'x', productionMode: 'repack' }, { grainVariety: 'x', productionMode: 'in_house' }],
    [],
  )
  assert.ok(!s.has('x'))
})

test('repack variety with a real sub-lot stays in the pool', () => {
  const s = computeNonMilledSet([{ grainVariety: 'y', productionMode: 'repack' }], ['y'])
  assert.ok(!s.has('y'))
})

test('null / missing productionMode counts as in-house (legacy jobs)', () => {
  const s = computeNonMilledSet([{ grainVariety: 'z', productionMode: null }], [])
  assert.ok(!s.has('z'))
})

test('jobs with no grainVariety are ignored', () => {
  const s = computeNonMilledSet([{ grainVariety: null, productionMode: 'repack' }], [])
  assert.equal(s.size, 0)
})
