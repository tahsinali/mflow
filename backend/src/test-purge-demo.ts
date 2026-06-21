import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Counter from './models/Counter'
import { purgeDemo } from './demo/purgeDemo'

const DEMO = 'millstory-demo'
const REAL = 'millstory-bangalore'

test('purgeDemo deletes only millstory-demo docs', async () => {
  await connectDB()
  await ProductionJob.create({
    orgId: DEMO,
    product: 'D',
    productCategory: 'flour',
    qty: 1,
    unit: 'kg',
    deliveryDeadline: new Date(),
    grainVariety: 'ragi',
    createdBy: 'demo'
  })
  const keep = await ProductionJob.create({
    orgId: REAL,
    product: 'R',
    productCategory: 'flour',
    qty: 1,
    unit: 'kg',
    deliveryDeadline: new Date(),
    grainVariety: 'ragi',
    createdBy: 'real'
  })
  await Counter.create({ key: `shortid:${DEMO}:SHA:20260621`, seq: 5 })
  const keepCounter = await Counter.create({ key: `shortid:${REAL}:SHA:20260621`, seq: 9 })

  await purgeDemo()

  assert.equal(await ProductionJob.countDocuments({ orgId: DEMO }), 0, 'demo jobs gone')
  assert.ok(await ProductionJob.findById(keep._id), 'real org job untouched')
  assert.equal(await Counter.countDocuments({ key: /millstory-demo/ }), 0, 'demo counters gone')
  assert.ok(await Counter.findById(keepCounter._id), 'real counter untouched')
})
