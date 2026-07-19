import { useEffect, useState } from 'react'
import { apiGet } from '../../api/client'

// Acceptance limits for a QC form, so a reading can be judged as it is typed. Mirrors the backend
// evaluator in services/qualitySpec.ts — an UNREVIEWED spec is treated as no spec, which is what
// lets copied defaults sit in the table without silently failing anyone's inspection.

export interface QualitySpecRow {
  parameter: string
  min: number | null
  max: number | null
  needsReview: boolean
}
export type Conformance = 'in' | 'out' | 'no_spec'

export function useQualitySpecs(stage: string | null, subjectRef: string | null) {
  const [specs, setSpecs] = useState<Record<string, QualitySpecRow>>({})

  useEffect(() => {
    if (!stage || !subjectRef) return
    let cancelled = false
    apiGet<{ specs: QualitySpecRow[] }>(
      `/quality/specs?stage=${encodeURIComponent(stage)}&subjectRef=${encodeURIComponent(subjectRef)}`)
      // A missing or forbidden spec list is non-fatal: the form renders exactly as it did before
      // specs existed. Never block a floor worker because the limits couldn't be loaded.
      .then(r => { if (!cancelled) setSpecs(Object.fromEntries((r.specs ?? []).map(s => [s.parameter, s]))) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [stage, subjectRef])

  const judge = (parameter: string, value: number | ''): Conformance => {
    const s = specs[parameter]
    if (!s || s.needsReview) return 'no_spec'
    if (s.min == null && s.max == null) return 'no_spec'
    if (value === '' || !Number.isFinite(Number(value))) return 'no_spec'
    const n = Number(value)
    if (s.min != null && n < s.min) return 'out'      // bounds inclusive — on the limit passes
    if (s.max != null && n > s.max) return 'out'
    return 'in'
  }

  /** "max 13.0" / "min 8.5" / "10–12" — the limit line shown under a field. */
  const limitLabel = (parameter: string): string | null => {
    const s = specs[parameter]
    if (!s || s.needsReview) return null
    if (s.min != null && s.max != null) return `${s.min}–${s.max}`
    if (s.max != null) return `max ${s.max}`
    if (s.min != null) return `min ${s.min}`
    return null
  }

  const outOfSpec = (values: Record<string, number | ''>): string[] =>
    Object.keys(values).filter(k => judge(k, values[k]) === 'out')

  return { specs, judge, limitLabel, outOfSpec }
}
