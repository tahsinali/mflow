import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { assignLotId } from './services/shortId'

test('assignLotId: GRN-<code>-<seq3>, increments per org+code', async () => {
  await connectDB()
  const a = await assignLotId('qa', 'wheat')
  const b = await assignLotId('qa', 'wheat')
  assert.equal(a, 'GRN-WH-001')
  assert.equal(b, 'GRN-WH-002')
  // different variety → own sequence
  const c = await assignLotId('qa', 'maize')
  assert.equal(c, 'GRN-MA-001')
  // different org → isolated
  const d = await assignLotId('other', 'wheat')
  assert.equal(d, 'GRN-WH-001')
})
