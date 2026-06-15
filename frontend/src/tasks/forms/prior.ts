// Prefill helpers for reopened tasks. The reopen flow preserves completionData;
// a fresh task has completionData = {} so these all fall back to empty defaults.
import { PSD_FIELDS, emptyPsdValues } from '../fields/psdFields'
import type { PsdValues } from '../fields/psdFields'

export type Bag = Record<string, unknown>

export const priorBag = (task: { completionData?: Bag }): Bag => task.completionData ?? {}

export const priorNum = (d: Bag, key: string, fallback: number | '' = ''): number | '' =>
  typeof d[key] === 'number' ? (d[key] as number) : fallback

export function priorEnum<T extends string>(d: Bag, key: string, allowed: readonly T[], fallback: T | null = null): T | null {
  return allowed.includes(d[key] as T) ? (d[key] as T) : fallback
}

export const priorStr = (d: Bag, key: string, fallback = ''): string =>
  typeof d[key] === 'string' ? (d[key] as string) : fallback

export const priorChecks = (d: Bag, key = 'checks'): Record<string, boolean> =>
  d[key] && typeof d[key] === 'object' ? { ...(d[key] as Record<string, boolean>) } : {}

export function priorPsdValues(d: Bag): PsdValues {
  const fr = d.fractions && typeof d.fractions === 'object' ? (d.fractions as Bag) : null
  const out = emptyPsdValues()
  if (fr) for (const f of PSD_FIELDS) if (typeof fr[f.key] === 'number') out[f.key] = fr[f.key] as number
  return out
}
