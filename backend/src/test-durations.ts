import { test } from 'vitest'
import assert from 'assert'
import { DEFAULT_EXPECTED_MINUTES, expectedMinutesFor } from './services/durations'

test('durations: default table + override precedence', () => {
  assert.equal(DEFAULT_EXPECTED_MINUTES['miller_milling'], 180)
  assert.equal(DEFAULT_EXPECTED_MINUTES['dispatcher_dispatch'], 30)
  // override wins over default
  assert.equal(expectedMinutesFor('miller_milling', { miller_milling: 240 }), 240)
  // falls back to default when no override
  assert.equal(expectedMinutesFor('miller_milling', {}), 180)
  // unknown taskType falls back to 60
  assert.equal(expectedMinutesFor('totally_unknown', {}), 60)
})
