import { apiGet } from '../api/client'
import type { ProgressResponse } from './types'
import { addDays } from './dates'

// A week's progress (orders, packing, dispatch), shared by Incoming demand, Progress and the week comparison. Asked
// for once and reused for a minute, so the page can start it the moment it opens — alongside the plan, not after
// it (Tahsin 2026-10-18: the demand view took ~4.5 s, one request waiting on the other).
const TTL = 60_000
const cache = new Map<string, { at: number; p: Promise<ProgressResponse> }>()
export function getProgress(start: string): Promise<ProgressResponse> {
  const hit = cache.get(start)
  if (hit && Date.now() - hit.at < TTL) return hit.p
  const p = apiGet<ProgressResponse>(`/planner/progress?start=${start}`)
  cache.set(start, { at: Date.now(), p })
  p.catch(() => cache.delete(start))
  return p
}
// Any span of days (Progress's filters, Tahsin 2026-11-19), cached the same way. The server takes up to 31 days.
export function getProgressRange(from: string, to: string): Promise<ProgressResponse> {
  const k = `${from}|${to}`
  const hit = cache.get(k)
  if (hit && Date.now() - hit.at < TTL) return hit.p
  const p = apiGet<ProgressResponse>(`/planner/progress?from=${from}&to=${to}`)
  cache.set(k, { at: Date.now(), p })
  p.catch(() => cache.delete(k))
  return p
}
// Any window: a 7-day one through the weekly call (the page asks for it early, so it is often already here), else a span.
export const getWindow = (from: string, to: string) => (addDays(from, 6) === to ? getProgress(from) : getProgressRange(from, to))
// The planner's own default window: the most recent Wednesday (backend weekStartFor), from the local date.
export function defaultWeekStart(now = new Date()): string {
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  const wd = new Date(`${today}T00:00:00Z`).getUTCDay()
  return addDays(today, -((wd - 3 + 7) % 7))
}

/** Forget cached weeks — after something that changes orders' dates (the PO aggregator), so the demand view re-reads. */
export function clearProgressCache(): void { cache.clear() }
