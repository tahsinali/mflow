import { test } from 'vitest'
import assert from 'assert'
import { unitBasisFor, expectedMinutesFor, DEFAULT_DURATION_MODEL } from './services/durations'

test('blend mix scales per-kg (not the flat fallback)', () => {
  assert.equal(unitBasisFor('blender_blend_mix'), 'kg')
  assert.deepEqual(DEFAULT_DURATION_MODEL['blender_blend_mix'], { setupMinutes: 20, perUnitMinutes: 0.08 })
  // 20 + 0.08 × kg
  assert.equal(expectedMinutesFor('blender_blend_mix', 1000, {}), 100)
  assert.equal(expectedMinutesFor('blender_blend_mix', 500, {}), 60)
})

test('blend mix respects a per-org override', () => {
  const ov = { blender_blend_mix: { setupMinutes: 30, perUnitMinutes: 0.05 } }
  assert.equal(expectedMinutesFor('blender_blend_mix', 1000, ov), 80) // 30 + 0.05×1000
})
