import { test } from 'vitest'
import assert from 'assert'
import { flagVisibleToRole } from './services/flags'

test('flags pure-function assertions', () => {
  // Managers see everything regardless of audience.
  assert.equal(flagVisibleToRole(['packer'], 'plant_manager'), true)
  assert.equal(flagVisibleToRole(['packer'], 'ops_manager'), true)

  // Non-managers see a flag only if their role is in the audience…
  assert.equal(flagVisibleToRole(['packer', 'siever'], 'packer'), true)
  assert.equal(flagVisibleToRole(['packer'], 'siever'), false)

  // …or if the flag is broadcast to 'common' (the floor PA).
  assert.equal(flagVisibleToRole(['common'], 'dispatcher'), true)
  assert.equal(flagVisibleToRole(['common'], 'miller'), true)

  // Empty audience → only managers see it.
  assert.equal(flagVisibleToRole([], 'packer'), false)
  assert.equal(flagVisibleToRole([], 'ops_manager'), true)
})
