import { useEffect, useState } from 'react'
import { ref, set, onValue, update } from 'firebase/database'
import { db } from '../firebase'
import { apiGet } from '../api/client'

// ONE floor-level mill-check timer per org (replaces the per-mill 45-min check cadence).
// RTDB path follows the same idiom as useMillTimer.ts: timers/{orgId}/{node}.
export interface FloorTimerData {
  dueAt: number
  intervalMinutes: number
  lastCheckAt: number | null
}

const FLOOR_NODE = 'floor-mill-check'

/**
 * Single floor-wide mill-check timer.
 *
 * - Reads `millCheckIntervalMinutes` from /mill-runs/config (fallback 45).
 * - Maintains ONE RTDB node at timers/{orgId}/floor-mill-check with
 *   `dueAt = now + intervalMinutes*60_000`.
 * - Initializes the node if absent and `shouldInit` is true (i.e. at least one
 *   mill is running) so the timer only starts ticking when there is work.
 *
 * @param shouldInit whether the timer should be created if it doesn't exist yet
 *                   (pass `true` when >= 1 mill is running).
 */
export function useFloorMillTimer(orgId: string, shouldInit: boolean) {
  const [timer, setTimer] = useState<FloorTimerData | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [intervalMinutes, setIntervalMinutes] = useState(45)
  const [now, setNow] = useState(Date.now())

  // Tick once a second for secondsLeft / isDue.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  // Pull the configurable interval.
  useEffect(() => {
    if (!orgId) return
    apiGet<{ millCheckIntervalMinutes: number }>('/mill-runs/config')
      .then(c => { if (Number.isFinite(c.millCheckIntervalMinutes)) setIntervalMinutes(c.millCheckIntervalMinutes) })
      .catch(() => {})
  }, [orgId])

  // Watch the single floor timer node.
  useEffect(() => {
    if (!orgId) return
    const timerRef = ref(db, `timers/${orgId}/${FLOOR_NODE}`)
    // Unsubscribe via the handle onValue returns — off(ref) would clobber the other
    // useFloorMillTimer consumer (MillCheckWatcher) listening on the same node.
    const unsub = onValue(timerRef, (snap) => {
      setTimer(snap.val() as FloorTimerData | null); setLoaded(true)
    })
    return () => unsub()
  }, [orgId])

  // Initialize the node when at least one mill is running and it's absent.
  // Wait for the first snapshot (`loaded`) so we never clobber an existing timer.
  useEffect(() => {
    if (!orgId || !shouldInit || !loaded || timer !== null) return
    const start = Date.now()
    set(ref(db, `timers/${orgId}/${FLOOR_NODE}`), {
      dueAt: start + intervalMinutes * 60 * 1000,
      intervalMinutes,
      lastCheckAt: null,
    } satisfies FloorTimerData).catch(() => {})
  }, [orgId, shouldInit, loaded, timer, intervalMinutes])

  const reset = async () => {
    if (!orgId) return
    const start = Date.now()
    await update(ref(db, `timers/${orgId}/${FLOOR_NODE}`), {
      dueAt: start + intervalMinutes * 60 * 1000,
      intervalMinutes,
      lastCheckAt: start,
    })
  }

  const dueAt = timer?.dueAt ?? null
  const secondsLeft = dueAt === null ? null : Math.max(0, Math.floor((dueAt - now) / 1000))
  const isDue = dueAt !== null && dueAt <= now

  return { dueAt, secondsLeft, isDue, intervalMinutes, reset }
}
