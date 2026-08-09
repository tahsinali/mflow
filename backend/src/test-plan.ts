import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { ProductionPlan } from './models/ProductionPlan'
import SubLot from './models/SubLot'
import ProductConfig from './models/ProductConfig'
import { as, makeOrg } from './test/http'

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

// Task 4: /plan routes — PUT upserts the day's plan; GET reads it back with progress derived live
// from non-reversed SubLots (never stored), plus the milled-variety picklist from ProductConfig.

test('PUT /plan then GET /plan: derived per-variety progress from non-reversed SubLots', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const pm = { roles: ['plant_manager'], orgId, uid: 'pm-1' }
  const day = '2026-08-09'

  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', updatedBy: 'seed' })

  const putRes = await as(pm).put('/api/plan').send({ day, lines: [{ variety: 'sharbati', targetKg: 3000 }] })
  assert.equal(putRes.status, 200, `PUT /plan failed: ${JSON.stringify(putRes.body)}`)
  assert.deepEqual(putRes.body.lines, [{ variety: 'sharbati', targetKg: 3000 }])
  assert.equal(putRes.body.varieties, undefined, 'PUT response must omit varieties per contract')

  // Record 980kg made toward it — a job-less, variety-keyed SubLot (plan-driven milling).
  await SubLot.create({
    orgId, index: 1, variety: 'sharbati', kg: 980, quality: 'normal',
    plannedForDay: day, qcPassed: true, expiresAt: new Date(Date.now() + 30 * 864e5), createdBy: 'u',
  } as any)
  // A reversed (corrected) lot must NOT count toward progress.
  await SubLot.create({
    orgId, index: 2, variety: 'sharbati', kg: 500, quality: 'normal',
    plannedForDay: day, qcPassed: true, createdBy: 'u', reversedAt: new Date(),
  } as any)

  const getRes = await as(pm).get(`/api/plan?day=${day}`)
  assert.equal(getRes.status, 200, `GET /plan failed: ${JSON.stringify(getRes.body)}`)
  assert.deepEqual(getRes.body.lines, [{ variety: 'sharbati', targetKg: 3000 }])
  assert.equal(getRes.body.progress.sharbati.producedKg, 980, 'producedKg wrong')
  assert.equal(getRes.body.progress.sharbati.toGoKg, 2020, 'toGoKg wrong')
  assert.ok(getRes.body.varieties.some((v: any) => v.key === 'sharbati'), 'expected sharbati in varieties list')
})

test('GET /plan defaults day to today (IST) when the query param is absent', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const pm = { roles: ['plant_manager'], orgId, uid: 'pm-2' }
  const istToday = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

  const res = await as(pm).get('/api/plan')
  assert.equal(res.status, 200)
  assert.equal(res.body.day, istToday, 'default day should be today in IST')
  assert.deepEqual(res.body.lines, [], 'no plan yet for today — expect empty lines')
})

test('PUT /plan rejects a malformed day with opaque 400 bad_day', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const pm = { roles: ['plant_manager'], orgId, uid: 'pm-3' }

  const res = await as(pm).put('/api/plan').send({ day: '09-08-2026', lines: [] })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'bad_day')
})

test('PUT /plan is denied to a role outside the planner allowlist', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const miller = { roles: ['miller'], orgId, uid: 'miller-1' }

  const res = await as(miller).put('/api/plan').send({ day: '2026-08-09', lines: [] })
  assert.equal(res.status, 403)
})

// Task 7 fix: read access is wider than write access. The siever production card (ProductionRun.tsx)
// reads /plan to populate its variety picker but must never be able to set targets — GET is allowed,
// PUT stays planner-only.

test('GET /plan is readable by siever (Task 7 production card reads today\'s plan)', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const pm = { roles: ['plant_manager'], orgId, uid: 'pm-4' }
  const siever = { roles: ['siever'], orgId, uid: 'siever-1' }
  const day = '2026-08-09'

  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', updatedBy: 'seed' })
  const putRes = await as(pm).put('/api/plan').send({ day, lines: [{ variety: 'sharbati', targetKg: 1000 }] })
  assert.equal(putRes.status, 200, `setup PUT /plan failed: ${JSON.stringify(putRes.body)}`)

  const res = await as(siever).get(`/api/plan?day=${day}`)
  assert.equal(res.status, 200, `siever GET /plan should succeed: ${JSON.stringify(res.body)}`)
  assert.deepEqual(res.body.lines, [{ variety: 'sharbati', targetKg: 1000 }])
  assert.ok(res.body.varieties.some((v: any) => v.key === 'sharbati'), 'expected sharbati in varieties list')
})

test('PUT /plan is still denied to siever — read access must not widen write access', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const siever = { roles: ['siever'], orgId, uid: 'siever-2' }

  const res = await as(siever).put('/api/plan').send({ day: '2026-08-09', lines: [{ variety: 'sharbati', targetKg: 500 }] })
  assert.equal(res.status, 403, 'siever must not be able to set plan targets')
})

test('GET /plan varieties: legacy config with NO stored productType counts as milled; blend excluded', async () => {
  await connectDB()
  const orgId = await makeOrg()
  const pm = { roles: ['plant_manager'], orgId, uid: 'pm-5' }
  // Explicit milled + explicit blend via the model (defaults applied).
  await ProductConfig.create({ orgId, productKey: 'turmeric', productType: 'milled', updatedBy: 'seed' })
  await ProductConfig.create({ orgId, productKey: 'pancake_mix', productType: 'blend', updatedBy: 'seed' })
  // Legacy doc: insert RAW (bypass the mongoose 'milled' default) so productType is truly absent —
  // this is the Sharbati-class config the exact {productType:'milled'} filter used to drop.
  await ProductConfig.collection.insertOne({ orgId, productKey: 'legacy_atta', updatedBy: 'seed' })

  const res = await as(pm).get('/api/plan')
  assert.equal(res.status, 200)
  const keys = (res.body.varieties as Array<{ key: string }>).map(v => v.key)
  assert.ok(keys.includes('turmeric'), 'explicit milled present')
  assert.ok(keys.includes('legacy_atta'), 'legacy (no productType) must appear — treated as milled')
  assert.ok(!keys.includes('pancake_mix'), 'explicit blend must be excluded')
})
