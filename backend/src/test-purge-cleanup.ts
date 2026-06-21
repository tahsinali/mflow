import { test } from 'vitest'
import assert from 'assert'
import { cleanupTaskTimers } from './services/timerCleanup'

test('cleanupTaskTimers is time-bounded despite a hanging RTDB', async () => {
  // Fake RTDB whose remove() never settles — simulates the expired-ADC hang.
  const hangingDb = { ref: () => ({ remove: () => new Promise<unknown>(() => {}) }) }

  const start = Date.now()
  await cleanupTaskTimers('millstory-bangalore', ['a', 'b', 'c'], 500, hangingDb)
  const elapsed = Date.now() - start

  // Must return promptly (bounded by perOpMs) and never throw, despite the hanging removes.
  assert.ok(elapsed < 2000, `cleanup should be time-bounded, took ${elapsed}ms`)
})
