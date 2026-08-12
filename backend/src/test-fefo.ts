import { test } from 'vitest'
import assert from 'assert'
import { byFefoKey } from './services/fefo'

test('byFefoKey: soonest-expiry first, null-expiry last, createdAt tiebreak', () => {
  const soon = { _id: 'soon', expiresAt: new Date('2026-01-05'), createdAt: new Date('2026-01-01') }
  const late = { _id: 'late', expiresAt: new Date('2026-01-20'), createdAt: new Date('2026-01-01') }
  const none = { _id: 'none', expiresAt: null, createdAt: new Date('2026-01-01') }
  const sorted = [none, late, soon].sort(byFefoKey).map(l => l._id)
  assert.deepEqual(sorted, ['soon', 'late', 'none'], 'dated soonest-first, null-expiry drawn last')

  // createdAt breaks ties among equal expiry
  const a = { _id: 'a', expiresAt: new Date('2026-01-10'), createdAt: new Date('2026-01-02') }
  const b = { _id: 'b', expiresAt: new Date('2026-01-10'), createdAt: new Date('2026-01-01') }
  assert.deepEqual([a, b].sort(byFefoKey).map(l => l._id), ['b', 'a'], 'older createdAt first on expiry tie')
})
