import { test } from 'vitest'
import assert from 'assert'
import { benchmarkKeyFor, expectedMinutesFor, unitBasisFor, DEFAULT_DURATION_MODEL } from './services/durations'

// Pack cluster: the machine/manual fill split now lives on the terminal Pack card (packer_box_and_carton).
test('benchmarkKeyFor: a machine-filled Pack card maps to its own key', () => {
  assert.equal(benchmarkKeyFor('packer_box_and_carton', 'machine'), 'packer_box_and_carton_machine')
  assert.equal(benchmarkKeyFor('packer_box_and_carton', 'manual'), 'packer_box_and_carton')
  assert.equal(benchmarkKeyFor('packer_box_and_carton', undefined), 'packer_box_and_carton')
  assert.equal(benchmarkKeyFor('miller_milling', 'machine'), 'miller_milling') // only the Pack card is split
})

test('machine Pack benchmark exists and has units basis', () => {
  assert.deepEqual(DEFAULT_DURATION_MODEL['packer_box_and_carton_machine'], { setupMinutes: 20, perUnitMinutes: 0.12 })
  assert.equal(unitBasisFor('packer_box_and_carton_machine'), 'units')
})

test('expectedMinutesFor: machine fill is faster than manual for the same volume', () => {
  // manual: 25 + 0.18*1000 = 205 ; machine: 20 + 0.12*1000 = 140
  assert.equal(expectedMinutesFor('packer_box_and_carton', 1000, {}, 'manual'), 205)
  assert.equal(expectedMinutesFor('packer_box_and_carton', 1000, {}, 'machine'), 140)
})

test('expectedMinutesFor: omitting fillMethod uses the manual (default) Pack benchmark', () => {
  assert.equal(expectedMinutesFor('packer_box_and_carton', 1000, {}), 205)
})

test('expectedMinutesFor: per-org override on the machine key wins', () => {
  const ov = { packer_box_and_carton_machine: { setupMinutes: 10, perUnitMinutes: 0.02 } }
  assert.equal(expectedMinutesFor('packer_box_and_carton', 1000, ov, 'machine'), 30) // 10 + 0.02*1000
})

test('retired task types are gone from the benchmark table', () => {
  for (const dead of ['packer_fill_pouches', 'packer_seal_pouches', 'siever_log_choker',
    'siever_clean_sieve_post_run', 'qm_metal_detection', 'dispatcher_dispatch', 'inventory_receive_goods']) {
    assert.equal(DEFAULT_DURATION_MODEL[dead], undefined, `${dead} dropped from durations`)
  }
})
