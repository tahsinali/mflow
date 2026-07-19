import QualitySpec from '../models/QualitySpec'
import { PARAMETERS_BY_KEY, type QualityStage } from '../constants/qualityParameters'

// The single place that decides whether a reading conforms. Pure and synchronous — callers load the
// specs. Shared verbatim by the QC forms, the Quality dashboard, and (project 2) the certificate
// renderer, so the three can never disagree about whether a batch was in spec.

export interface LoadedSpec {
  parameter: string
  min: number | null
  max: number | null
  needsReview: boolean
}

export type Conformance = 'in' | 'out' | 'no_spec'

export interface ReadingResult {
  parameter: string
  label: string
  unit: string
  value: number | null
  min: number | null
  max: number | null
  conformance: Conformance
}

/**
 * A spec applies only when it is active AND reviewed. An unreviewed copied default reads as
 * `no_spec`, so the forms behave exactly as they did before anyone touched the table — that is what
 * lets the registry be filled in gradually instead of as a launch event.
 */
export function evaluateReading(spec: LoadedSpec | undefined, value: unknown): Conformance {
  if (!spec || spec.needsReview) return 'no_spec'
  if (spec.min == null && spec.max == null) return 'no_spec'
  const n = typeof value === 'number' ? value : Number(value)
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return 'no_spec'
  // Bounds are inclusive: a reading exactly on the limit passes.
  if (spec.min != null && n < spec.min) return 'out'
  if (spec.max != null && n > spec.max) return 'out'
  return 'in'
}

export interface ReadingsSummary {
  results: ReadingResult[]
  outOfSpec: ReadingResult[]
  hasSpecs: boolean
}

/** Evaluate a whole completionData bag against the specs loaded for that stage + subject. */
export function evaluateReadings(specs: LoadedSpec[], data: Record<string, unknown> | null | undefined): ReadingsSummary {
  const byParam = new Map(specs.map(s => [s.parameter, s]))
  const results: ReadingResult[] = []
  for (const [key, spec] of byParam) {
    const meta = PARAMETERS_BY_KEY[key]
    if (!meta) continue                       // spec row for a parameter no longer in the registry
    const raw = data?.[key]
    const n = raw === null || raw === undefined || raw === '' ? null : Number(raw)
    results.push({
      parameter: key,
      label: meta.label,
      unit: meta.unit,
      value: n !== null && Number.isFinite(n) ? n : null,
      min: spec.min,
      max: spec.max,
      conformance: evaluateReading(spec, raw),
    })
  }
  return {
    results,
    outOfSpec: results.filter(r => r.conformance === 'out'),
    hasSpecs: results.some(r => r.conformance !== 'no_spec'),
  }
}

/** Load the applicable specs for a stage + subject. Unreviewed rows are returned so the editor can
 *  show them; `evaluateReading` is what refuses to apply them. */
export async function loadSpecs(orgId: string, stage: QualityStage, subjectRef: string): Promise<LoadedSpec[]> {
  const rows = await QualitySpec.find({ orgId, stage, subjectRef, active: true }).lean()
  return (rows as any[]).map(r => ({
    parameter: r.parameter,
    min: r.min ?? null,
    max: r.max ?? null,
    needsReview: !!r.needsReview,
  }))
}

/**
 * Did this submission pass overall while some reading was out of spec? That is allowed but never
 * silent — the route requires a justification, and the dashboard surfaces it. Generalises the
 * `overrodeFailingChecks` pattern already in MoistureForm.
 */
export function isOverride(summary: ReadingsSummary, result: unknown): boolean {
  return result === 'pass' && summary.outOfSpec.length > 0
}

/**
 * Which (stage, subject) governs a QC task's readings?
 *
 *   qm_flour_moisture_test  → intermediate_goods, keyed by the job's grainVariety (productKey)
 *   qm_grain_inspection     → grain_inspection, keyed by the declared lots' raw material
 *
 * Returns null when no single subject governs, which is deliberate for one real case: a BLEND
 * inspection declares lots from several raw materials but records only ONE set of readings, so no
 * material's limits can honestly be said to apply to them. Rather than silently picking one (or
 * inventing a "strictest wins" rule the QM never agreed to), conformance is simply not evaluated —
 * the form behaves as it did before. Revisit if/when the form records readings per ingredient.
 */
export function specSubjectForTask(
  taskType: string,
  job: { grainVariety?: string | null } | null,
  completionData: Record<string, unknown> | null | undefined,
): { stage: QualityStage; subjectRef: string } | null {
  if (taskType === 'qm_flour_moisture_test') {
    const key = String(job?.grainVariety ?? '').trim()
    return key ? { stage: 'intermediate_goods', subjectRef: key } : null
  }
  if (taskType === 'qm_grain_inspection' || taskType === 'qm_incoming_goods_check') {
    const declared = Array.isArray(completionData?.declaredLots) ? completionData!.declaredLots as any[] : []
    const materials = [...new Set(declared.map(d => String(d?.rawMaterialId ?? '')).filter(Boolean))]
    return materials.length === 1 ? { stage: 'grain_inspection', subjectRef: materials[0] } : null
  }
  return null
}
