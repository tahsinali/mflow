export const PSD_FIELDS = [
  { key: 'm425', label: '425 µm (% retained)' },
  { key: 'm300', label: '300 µm (% retained)' },
  { key: 'm212', label: '212 µm (% retained)' },
  { key: 'm150', label: '150 µm (% retained)' },
  { key: 'm118', label: '118 µm (% retained)' },
  { key: 'passedThrough', label: 'Passed through 118 µm (%)' },
] as const

export type PsdKey = typeof PSD_FIELDS[number]['key']
export type PsdRange = { min: number; max: number }
export type PsdSpec = Record<PsdKey, PsdRange>
export type PsdValues = Record<PsdKey, number | ''>

export const emptyPsdValues = (): PsdValues =>
  Object.fromEntries(PSD_FIELDS.map(f => [f.key, ''])) as PsdValues

export interface PsdEval {
  fractions: Record<PsdKey, number>
  perField: Record<PsdKey, { value: number; inRange: boolean }>
  totalRecovery: number
  inRangeCount: number
  psdResult: 'pass' | 'fail'
  recoveryWarning: string | null
  complete: boolean
}

export function evaluatePSD(spec: PsdSpec, values: PsdValues): PsdEval {
  const fractions = {} as Record<PsdKey, number>
  const perField = {} as Record<PsdKey, { value: number; inRange: boolean }>
  let inRangeCount = 0
  let total = 0
  let complete = true
  for (const { key } of PSD_FIELDS) {
    const raw = values[key]
    const entered = raw !== '' && Number.isFinite(Number(raw))
    if (!entered) complete = false
    const num = entered ? Number(raw) : 0
    const r = spec[key]
    const inRange = entered && !!r && num >= r.min && num <= r.max
    if (inRange) inRangeCount++
    fractions[key] = num
    perField[key] = { value: num, inRange }
    total += num
  }
  const totalRecovery = Number(total.toFixed(2))
  let recoveryWarning: string | null = null
  if (complete && totalRecovery > 100) recoveryWarning = `Total recovery ${totalRecovery}% exceeds 100% — check measurements.`
  else if (complete && totalRecovery < 98) recoveryWarning = `Total recovery ${totalRecovery}% is below 98% — check measurements.`
  return {
    fractions, perField, totalRecovery, inRangeCount,
    psdResult: inRangeCount >= 4 ? 'pass' : 'fail',
    recoveryWarning, complete,
  }
}
