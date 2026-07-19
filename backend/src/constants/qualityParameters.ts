// The closed vocabulary of scalar quality parameters MFlow can hold a spec for. A constant, not data:
// adding a parameter is an edit here plus a QualitySpec row, never a schema change.
//
// `key` mirrors the field name in Task.completionData EXACTLY, so the evaluator needs no mapping.
//
// PSD is deliberately absent. It has a different shape (six mesh fractions + a 4-of-6 pass rule) and
// keeps its own home on ProductConfig.psdSpec and its own evaluator — see constants/psd.ts.
//
// `publicLabel` / `plainMeaning` are what a customer sees on a certificate or hears from Mili. They
// are DRAFTS, editable by the QM (overrides live in QualityParameterWording).
//
//   HARD RULE for this copy: describe what is MEASURED, never what it does for the eater.
//   "Ash reflects how much of the outer grain layers remain" is a factual description.
//   "Higher ash is more nutritious" is a health claim, and health claims are regulated.

export type QualityStage = 'grain_inspection' | 'intermediate_goods'

export interface QualityParameter {
  key: string
  label: string           // internal, shown to staff
  unit: string
  stages: QualityStage[]
  publicLabel: string     // customer-facing name
  plainMeaning: string    // one sentence, customer-facing
}

export const QUALITY_PARAMETERS: QualityParameter[] = [
  {
    key: 'moisture', label: 'Moisture', unit: '%',
    stages: ['grain_inspection', 'intermediate_goods'],
    publicLabel: 'Moisture',
    plainMeaning: 'How much water the grain or flour holds. Lower moisture keeps it stable in storage and slows spoiling.',
  },
  {
    key: 'foreignMatter', label: 'Foreign matter', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Foreign matter',
    plainMeaning: 'Anything in the grain that is not grain — dust, chaff, husk or stones — removed during cleaning.',
  },
  {
    key: 'broken', label: 'Broken / damaged', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Broken grain',
    plainMeaning: 'The share of kernels that arrived cracked or split rather than whole.',
  },
  {
    key: 'liveInsects', label: 'Live insects', unit: 'count',
    stages: ['grain_inspection'],
    publicLabel: 'Live insects',
    plainMeaning: 'Live insects found while inspecting a sample of the grain.',
  },
  {
    key: 'weevilled', label: 'Weevilled', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Weevil-damaged grain',
    plainMeaning: 'The share of kernels showing damage from weevils.',
  },
  {
    key: 'admixture', label: 'Admixture', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Admixture',
    plainMeaning: 'The share of grain from a different variety or crop mixed into the lot.',
  },
  {
    key: 'discoloured', label: 'Discoloured', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Discoloured grain',
    plainMeaning: 'The share of kernels that are off-colour compared with sound grain.',
  },
  {
    key: 'bulkDensity', label: 'Bulk density', unit: 'kg/L',
    stages: ['grain_inspection'],
    publicLabel: 'Bulk density',
    plainMeaning: 'The weight of grain that fills a set volume — a standard measure of how well-filled the kernels are.',
  },
  {
    key: 'ash', label: 'Ash', unit: '%',
    stages: ['intermediate_goods'],
    publicLabel: 'Mineral (ash) content',
    plainMeaning: 'The mineral residue left when a sample is burned. It reflects how much of the outer grain layers remain in the flour.',
  },
  {
    key: 'gluten', label: 'Gluten', unit: '%',
    stages: ['intermediate_goods'],
    publicLabel: 'Gluten',
    plainMeaning: 'The protein that forms when flour is mixed with water and gives dough its stretch.',
  },
]

export const PARAMETERS_BY_KEY: Record<string, QualityParameter> =
  Object.fromEntries(QUALITY_PARAMETERS.map(p => [p.key, p]))

export const parametersForStage = (stage: QualityStage): QualityParameter[] =>
  QUALITY_PARAMETERS.filter(p => p.stages.includes(stage))

export const QUALITY_STAGES: QualityStage[] = ['grain_inspection', 'intermediate_goods']
export const isQualityStage = (s: unknown): s is QualityStage =>
  QUALITY_STAGES.includes(s as QualityStage)
