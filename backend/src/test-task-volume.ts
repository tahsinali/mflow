import { test } from 'vitest'
import assert from 'assert'
import { taskVolume } from './services/durations'

test('taskVolume: kg basis pulls job.qty', () => {
  assert.equal(taskVolume('miller_milling', { qty: 1500, targetUnits: 900 }), 1500)
  assert.equal(taskVolume('siever_sieve_run', { qty: 1500, targetUnits: 900 }), 1500)
})

test('taskVolume: units basis pulls job.targetUnits', () => {
  assert.equal(taskVolume('packer_code_all_pouches', { qty: 1500, targetUnits: 900 }), 900)
  assert.equal(taskVolume('packer_box_and_carton', { qty: 1500, targetUnits: 900 }), 900)
})

test('taskVolume: fixed tasks are 0', () => {
  assert.equal(taskVolume('qm_grain_inspection', { qty: 1500, targetUnits: 900 }), 0)
})

test('taskVolume: missing/null quantities coerce to 0', () => {
  assert.equal(taskVolume('miller_milling', { qty: null, targetUnits: null }), 0)
  assert.equal(taskVolume('packer_code_all_pouches', {}), 0)
})
