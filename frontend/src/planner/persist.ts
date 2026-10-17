import { useEffect, useState } from 'react'

// Search / filter / tab choices that survive leaving a Task Planner page and coming back (Tahsin 2026-10-17:
// losing your place is annoying). Kept for this browser tab only (sessionStorage), so a fresh tab starts clean.
// Storage can be blocked (private window): then it is plain useState.
const PREFIX = 'planner:'

export function readPersisted<T>(key: string, initial: T): T {
  try { const raw = sessionStorage.getItem(PREFIX + key); return raw == null ? initial : (JSON.parse(raw) as T) } catch { return initial }
}
export function writePersisted(key: string, value: unknown) {
  try { sessionStorage.setItem(PREFIX + key, JSON.stringify(value)) } catch { /* storage blocked: keep in memory only */ }
}

export function usePersisted<T>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => readPersisted(key, initial))
  useEffect(() => { writePersisted(key, v) }, [key, v])
  return [v, setV] as const
}

/** A Set kept as an array in storage. */
export function usePersistedSet(key: string) {
  const [arr, setArr] = usePersisted<string[]>(key, [])
  const [set, setSet] = useState<Set<string>>(() => new Set(arr))
  useEffect(() => { setArr([...set]) }, [set, setArr])
  return [set, setSet] as const
}
