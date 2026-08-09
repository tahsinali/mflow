import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { ProductionPlan } from './models/ProductionPlan'

// Task 3: ProductionPlan is one mutable plan per org per day — the manager's daily
// [variety, target kg] intent. The unique {orgId, day} index is what makes upsert-by-day safe:
// a second create for the same org+day must collide rather than silently spawning a duplicate plan.

test('ProductionPlan: one plan per org per day (unique {orgId, day})', async () => {
  await connectDB()
  // In-memory Mongo does not build indexes until asked — without this the unique index isn't
  // enforced yet and the duplicate create below would wrongly succeed.
  await ProductionPlan.init()

  const orgId = 'test-plan-org'
  const day = '2026-08-09'
  await ProductionPlan.deleteMany({ orgId })

  await ProductionPlan.create({
    orgId, day, lines: [{ variety: 'sharbati', targetKg: 3000 }], createdBy: 'm', updatedBy: 'm',
  })

  let threw = false
  try {
    await ProductionPlan.create({ orgId, day, lines: [], createdBy: 'm', updatedBy: 'm' })
  } catch {
    threw = true
  }
  assert.ok(threw, 'expected unique {orgId,day} violation on second create for same org+day')

  await ProductionPlan.deleteMany({ orgId })
})
