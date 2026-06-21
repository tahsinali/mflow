import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Organization from './models/Organization'
import Equipment from './models/Equipment'
import { seedDemoOrg, DEMO_ORG } from './demo/seedDemo'

test('seedDemoOrg upserts one demo org + 10 mills, idempotently', async () => {
  await connectDB()
  await seedDemoOrg()
  await seedDemoOrg() // run twice — must not duplicate
  assert.equal(await Organization.countDocuments({ slug: DEMO_ORG }), 1, 'exactly one demo org')
  assert.equal(await Equipment.countDocuments({ orgId: DEMO_ORG }), 10, 'exactly 10 mills, no dupes')
})
