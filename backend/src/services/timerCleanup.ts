import { getDatabase } from 'firebase-admin/database'

// Minimal shape we need from an RTDB instance (so tests can inject a fake).
export interface TimerDb {
  ref(path: string): { remove(): Promise<unknown> }
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('rtdb_timeout')), ms)),
  ])

// Best-effort, time-bounded RTDB timer cleanup. NEVER hangs and NEVER throws — a broken or slow
// RTDB (e.g. expired ADC credentials) must not be able to block or fail the caller.
export async function cleanupTaskTimers(
  orgId: string,
  taskIds: string[],
  perOpMs = 3000,
  db?: TimerDb,
): Promise<void> {
  try {
    const database = db ?? (getDatabase() as unknown as TimerDb)
    await Promise.allSettled(
      taskIds.map((id) => withTimeout(database.ref(`timers/${orgId}/${id}`).remove(), perOpMs)),
    )
  } catch (e) {
    console.error('[purge] RTDB cleanup failed (non-fatal)', e)
  }
}
