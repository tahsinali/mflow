import assert from 'assert'
import { cleanupTaskTimers } from './services/timerCleanup'

async function main() {
  // Fake RTDB whose remove() never settles — simulates the expired-ADC hang.
  const hangingDb = { ref: () => ({ remove: () => new Promise<unknown>(() => {}) }) }

  const start = Date.now()
  await cleanupTaskTimers('millstory-bangalore', ['a', 'b', 'c'], 500, hangingDb)
  const elapsed = Date.now() - start

  // Must return promptly (bounded by perOpMs) and never throw, despite the hanging removes.
  assert.ok(elapsed < 2000, `cleanup should be time-bounded, took ${elapsed}ms`)
  console.log(`✓ cleanupTaskTimers bounded a hanging RTDB in ${elapsed}ms, never threw`)
  process.exit(0)
}
main()
