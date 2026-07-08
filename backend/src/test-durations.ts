import { test } from 'vitest'
import assert from 'assert'
import {
  DEFAULT_DURATION_MODEL, TASK_UNIT_BASIS, unitBasisFor, expectedMinutesFor,
} from './services/durations'

test('durations: unit basis map', () => {
  assert.equal(unitBasisFor('miller_milling'), 'kg')
  assert.equal(unitBasisFor('packer_box_and_carton'), 'units')
  assert.equal(unitBasisFor('qm_grain_inspection'), 'none')
  assert.equal(unitBasisFor('totally_unknown'), 'none') // default
})

test('durations: linear model — volume scales kg/units tasks', () => {
  // miller_milling default: setup 30 + 0.15/kg → 1000kg = 180, 100kg = 45
  assert.equal(expectedMinutesFor('miller_milling', 1000, {}), 180)
  assert.equal(expectedMinutesFor('miller_milling', 100, {}), 45)
})

test('durations: fixed (none) tasks ignore volume', () => {
  // qm_grain_inspection: setup 20 + 0/unit, basis none → always 20
  assert.equal(expectedMinutesFor('qm_grain_inspection', 0, {}), 20)
  assert.equal(expectedMinutesFor('qm_grain_inspection', 5000, {}), 20)
})

test('durations: per-org override replaces the model', () => {
  const ov = { miller_milling: { setupMinutes: 60, perUnitMinutes: 0.2 } }
  assert.equal(expectedMinutesFor('miller_milling', 1000, ov), 260) // 60 + 200
})

test('durations: unknown taskType falls back to setup 60, perUnit 0', () => {
  assert.equal(expectedMinutesFor('totally_unknown', 9999, {}), 60)
})

test('durations: result floored at 1', () => {
  const ov = { packer_seal_pouches: { setupMinutes: 0, perUnitMinutes: 0 } }
  assert.equal(expectedMinutesFor('packer_seal_pouches', 0, ov), 1)
})

test('durations: DEFAULT_DURATION_MODEL covers every basis key', () => {
  for (const tt of Object.keys(TASK_UNIT_BASIS)) {
    assert.ok(DEFAULT_DURATION_MODEL[tt], `missing default model for ${tt}`)
  }
})
