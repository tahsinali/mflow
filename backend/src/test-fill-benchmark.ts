import { test } from 'vitest'
import assert from 'assert'
import { benchmarkKeyFor, expectedMinutesFor, unitBasisFor, DEFAULT_DURATION_MODEL } from './services/durations'

test('benchmarkKeyFor: machine fill maps to its own key', () => {
  assert.equal(benchmarkKeyFor('packer_fill_pouches', 'machine'), 'packer_fill_pouches_machine')
  assert.equal(benchmarkKeyFor('packer_fill_pouches', 'manual'), 'packer_fill_pouches')
  assert.equal(benchmarkKeyFor('packer_fill_pouches', undefined), 'packer_fill_pouches')
  assert.equal(benchmarkKeyFor('miller_milling', 'machine'), 'miller_milling') // only fill is split
})

test('machine-fill benchmark exists and has units basis', () => {
  assert.deepEqual(DEFAULT_DURATION_MODEL['packer_fill_pouches_machine'], { setupMinutes: 15, perUnitMinutes: 0.04 })
  assert.equal(unitBasisFor('packer_fill_pouches_machine'), 'units')
})

test('expectedMinutesFor: machine fill is faster than manual for the same volume', () => {
  // manual: 20 + 0.10*1000 = 120 ; machine: 15 + 0.04*1000 = 55
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, {}, 'manual'), 120)
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, {}, 'machine'), 55)
})

test('expectedMinutesFor: omitting fillMethod uses the manual (default) benchmark', () => {
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, {}), 120)
})

test('expectedMinutesFor: per-org override on the machine key wins', () => {
  const ov = { packer_fill_pouches_machine: { setupMinutes: 10, perUnitMinutes: 0.02 } }
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, ov, 'machine'), 30) // 10 + 0.02*1000
})
