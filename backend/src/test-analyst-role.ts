import { test, afterAll } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { ROLES } from './services/roles'
import User from './models/User'

const TEST_UID = 'a1-analyst-test'

afterAll(async () => {
  await connectDB()
  await User.deleteOne({ firebaseUid: TEST_UID })
})

test('analyst is a known role', () => {
  assert.ok((ROLES as readonly string[]).includes('analyst'))
})

test('a user can be created with the analyst role', async () => {
  await connectDB()
  // Remove any leftover from a previous run before creating
  await User.deleteOne({ firebaseUid: TEST_UID })
  const u = await User.create({ firebaseUid: TEST_UID, orgId: 'role-test', email: 'analyst-test@test.in', displayName: 'Analyst', roles: ['analyst'] })
  assert.deepEqual(u.roles, ['analyst'])
})
