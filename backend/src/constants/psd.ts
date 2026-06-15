export const PSD_KEYS = ['m425', 'm300', 'm212', 'm150', 'm118', 'passedThrough'] as const
export type PsdKey = typeof PSD_KEYS[number]

export const PSD_DEFAULT_SPEC: Record<PsdKey, { min: number; max: number }> = {
  m425: { min: 0, max: 0.1 },
  m300: { min: 0.4, max: 1 },
  m212: { min: 6, max: 9 },
  m150: { min: 10, max: 12 },
  m118: { min: 12, max: 15 },
  passedThrough: { min: 65, max: 70 },
}
