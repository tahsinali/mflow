import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import SystemFlag from './models/SystemFlag'
import { resolveAgedFlags } from './services/flags'

// Retention sweep: open, non-critical alarms older than the window auto-resolve (kept in DB, so trace
// still sees them). Recent alarms and safety-critical types stay open regardless of age.

const NOW = new Date('2026-07-16T00:00:00.000Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000)

async function flag(orgId: string, type: string, createdAt: Date, status: 'open' | 'resolved' = 'open') {
  const f = await SystemFlag.create({ orgId, type, severity: 'warning', source: 'test',
    audience: ['plant_manager'], message: `${type} flag`, status, createdBy: 'system' })
  // createdAt is immutable under Mongoose timestamps — backdate via the raw driver.
  await SystemFlag.collection.updateOne({ _id: f._id }, { $set: { createdAt } })
  return f
}

test('ages out old non-critical open flags; keeps recent, critical, and already-resolved', async () => {
  await connectDB()
  const orgId = 'flag-retention'
  const oldNonCritical = await flag(orgId, 'low_stock', daysAgo(100))
  const recentNonCritical = await flag(orgId, 'low_stock', daysAgo(10))
  const oldCritical = await flag(orgId, 'qc_hold', daysAgo(100))       // exempt
  const oldCompliance = await flag(orgId, 'compliance_fail', daysAgo(200)) // exempt
  const alreadyResolved = await flag(orgId, 'low_stock', daysAgo(100), 'resolved')

  const n = await resolveAgedFlags(orgId, NOW)
  assert.equal(n, 1, 'only the one old non-critical open flag ages out')

  const status = async (id: unknown) => (await SystemFlag.findById(id))!.get('status')
  assert.equal(await status(oldNonCritical._id), 'resolved')
  assert.equal((await SystemFlag.findById(oldNonCritical._id))!.get('resolvedBy'), 'system')
  assert.equal(await status(recentNonCritical._id), 'open')   // within window
  assert.equal(await status(oldCritical._id), 'open')         // exempt type
  assert.equal(await status(oldCompliance._id), 'open')       // exempt type
  assert.equal(await status(alreadyResolved._id), 'resolved') // untouched
})

test('respects a custom retention window', async () => {
  await connectDB()
  const orgId = 'flag-retention-window'
  await flag(orgId, 'low_stock', daysAgo(40))
  assert.equal(await resolveAgedFlags(orgId, NOW, 90), 0, '40d < 90d window: stays open')
  assert.equal(await resolveAgedFlags(orgId, NOW, 30), 1, '40d > 30d window: ages out')
})
