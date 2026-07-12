import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { ROLES } from './services/roles'
import User from './models/User'

test('analyst is a known role', () => {
  assert.ok((ROLES as readonly string[]).includes('analyst'))
})

test('a user can be created with the analyst role', async () => {
  await connectDB()
  const u = await User.create({ firebaseUid: 'a1-analyst-test', orgId: 'role-test', email: 'analyst-test@test.in', displayName: 'Analyst', roles: ['analyst'] })
  assert.deepEqual(u.roles, ['analyst'])
})
