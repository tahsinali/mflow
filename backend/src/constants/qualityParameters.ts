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
    key: 'broken', label: 'Broken grains', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Broken grain',
    plainMeaning: 'The share of kernels that arrived cracked or split rather than whole.',
  },
  {
    key: 'damaged', label: 'Damaged grains', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Damaged grain',
    plainMeaning: 'The share of kernels showing damage — sprouted, heat- or pest-marked — apart from clean breaks.',
  },
  {
    key: 'liveInsects', label: 'Live insects', unit: 'count',
    stages: ['grain_inspection'],
    publicLabel: 'Live insects',
    plainMeaning: 'Live insects found while inspecting a sample of the grain.',
  },
  {
    key: 'deadInsects', label: 'Dead insects / fragments', unit: 'count',
    stages: ['grain_inspection'],
    publicLabel: 'Dead insects',
    plainMeaning: 'Dead insects or insect fragments found while inspecting a sample of the grain.',
  },
  {
    key: 'weevilled', label: 'Weevilled', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Weevil-damaged grain',
    plainMeaning: 'The share of kernels showing damage from weevils.',
  },
  {
    key: 'admixture', label: 'Foreign edible grains', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Foreign edible grains',
    plainMeaning: 'The share of edible grains from a different crop or variety mixed into the lot.',
  },
  {
    key: 'discoloured', label: 'Mouldy / discoloured', unit: 'count',
    stages: ['grain_inspection'],
    publicLabel: 'Discoloured grain',
    plainMeaning: 'The number of mould-marked or off-colour kernels found in the inspected sample.',
  },
  {
    key: 'chalky', label: 'Chalky / black tip', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Chalky / black-tip grain',
    plainMeaning: 'The share of kernels with chalky patches or a darkened tip.',
  },
  {
    key: 'immature', label: 'Immature / shrivelled', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Immature grain',
    plainMeaning: 'The share of kernels that are shrivelled or did not fill out fully.',
  },
  {
    key: 'sizeUniformity', label: 'Grain size uniformity', unit: '%',
    stages: ['grain_inspection'],
    publicLabel: 'Size uniformity',
    plainMeaning: 'The share of kernels that fall within the expected size range for the variety.',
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
    key: 'gluten', label: 'Gluten / protein', unit: '%',
    stages: ['grain_inspection', 'intermediate_goods'],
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
