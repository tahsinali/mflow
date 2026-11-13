import { randomUUID } from 'crypto'
import Lease from '../models/Lease'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/**
 * Run `fn` while holding the lease `key`, so concurrent callers for the same key run one at a time —
 * across Cloud Run instances. `holdMs` is the most a crashed holder can block the key. If the lease
 * cannot be had within `waitMs`, `fn` runs anyway (logged): for the callers here a rare split is
 * better than dropping work.
 */
export async function withLease<T>(key: string, fn: () => Promise<T>, opts: { holdMs?: number; waitMs?: number } = {}): Promise<T> {
  const holdMs = opts.holdMs ?? 120_000
  const deadline = Date.now() + (opts.waitMs ?? 60_000)
  const token = randomUUID()
  let held = false
  while (!held) {
    try {
      await Lease.create({ _id: key, token, expiresAt: new Date(Date.now() + holdMs) })
      held = true
    } catch (err: any) {
      if (err?.code !== 11000) throw err
      await Lease.deleteOne({ _id: key, expiresAt: { $lt: new Date() } })   // a crashed holder's lease
      if (Date.now() > deadline) { console.warn(`[lease] ${key}: not acquired in time — running unlocked`); break }
      await sleep(150 + Math.random() * 200)
    }
  }
  try {
    return await fn()
  } finally {
    if (held) await Lease.deleteOne({ _id: key, token }).catch(e => console.error('[lease] release failed', key, e))
  }
}
